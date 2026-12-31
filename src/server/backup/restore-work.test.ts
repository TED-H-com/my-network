import { createWriteStream } from "node:fs";
import { join } from "node:path";
import { DeleteQueryNode } from "kysely";
import { expect, it, vi } from "vitest";
import { signedInApp } from "../../../test/helpers/http.ts";
import { contact, person } from "../../../test/helpers/people.ts";
import { createTestRuntime, openSecondDatabase } from "../../../test/helpers/runtime.ts";
import { Hold, readsTable } from "../../../test/helpers/staging.ts";
import { walletPreviewSchema } from "../../shared/wallet.ts";
import { createSession, findSession } from "../auth/sessions.ts";
import { createApiToken, findApiToken } from "../auth/tokens.ts";
import type { AppContext } from "../context.ts";
import { restoreInstallationBackup, writeInstallationBackup } from "../domain/backup.ts";
import { duplicateScanHandlers, startDuplicateScan } from "../domain/duplicate-scan.ts";
import { sweepUnreferencedBlobs } from "../domain/lifecycle.ts";
import { savePerson } from "../domain/people.ts";
import { cardJobHandlers, reconcileCards } from "../domain/pipeline.ts";
import { watchComparisonExpiry } from "../domain/reading-compare.ts";
import { configureSchedule, scheduledBackups } from "../domain/scheduled-backups.ts";
import { readSetting, writeSetting } from "../domain/settings.ts";
import { dailySend, queueSend } from "../google/jobs.ts";
import * as wallet from "../import/wallet/apply.ts";
import * as maintenance from "../jobs/maintenance.ts";
import {
	claimJob,
	completeJob,
	enqueueJob,
	enqueueNewJobs,
	failJob,
	getJob,
	releaseJob,
} from "../jobs/queue.ts";
import { createJobWorker } from "../jobs/worker.ts";
import { encryptSecret } from "../secrets.ts";

it("keeps a queued duplicate scan from adding questions to restored contacts", async () => {
	const source = await createTestRuntime();
	const target = await createTestRuntime();
	const { ctx } = target;
	const worker = createJobWorker(ctx, duplicateScanHandlers(ctx));
	try {
		for (const latin of ["First Example", "Second Example"]) {
			const edit = person({ latin }, { contacts: [contact("email", "shared@example.test")] });
			await savePerson(source.ctx, null, { edit, baseUpdatedAt: null }, "owner");
		}
		const file = join(source.dataDir, "backup.zip");
		await writeInstallationBackup(source.ctx, createWriteStream(file));
		await startDuplicateScan(ctx);
		const result = await restoreInstallationBackup(ctx, file).catch((error: unknown) => error);
		await worker.idle();
		const questions = await ctx.db.selectFrom("review_item").select("kind").execute();
		expect(questions).toEqual([]);
		expect(result).toMatchObject({
			code: "conflict",
			details: { reason: "restore_busy", work: "people.duplicates" },
		});
	} finally {
		await worker.stop();
		await Promise.all([source.dispose(), target.dispose()]);
	}
});

const kinds = [
	"card.prepare",
	"card.read",
	"card.candidates",
	"card.compare",
	"card.research",
	"tags.suggest",
	"faces.backfill",
	"face.calibrate",
	"people.duplicates",
	"line.picture",
	"google_import",
	"google_receive",
	"google_send",
];

function refusal(work: string) {
	return { code: "conflict", details: { reason: "restore_busy", work } };
}

it("refuses delayed and running jobs of every kind, including retries, but accepts finished history", async ({
	onTestFinished,
}) => {
	const runtime = await createTestRuntime();
	onTestFinished(() => runtime.dispose());
	const { ctx } = runtime;
	const { db } = ctx;
	expect(Object.values(cardJobHandlers(ctx)).flatMap(Object.keys).sort()).toEqual(
		kinds.filter((k) => !k.startsWith("google_")).sort(),
	);
	const path = join(runtime.dataDir, "empty.zip");
	await writeInstallationBackup(ctx, createWriteStream(path));
	const at = ctx.now().toISOString();
	const later = new Date(ctx.now().getTime() + 86400000).toISOString();
	const workerId = "scan";
	for (const kind of [...kinds, "unrecognized"]) {
		const { id } = await enqueueJob(db, at, { kind, runAfter: later, payload: null });
		const reason = refusal(kind === "unrecognized" ? "other" : kind);
		await expect(restoreInstallationBackup(ctx, path), kind).rejects.toMatchObject(reason);
		expect(await claimJob(ctx, later, { workerId, leaseMs: 1 })).toMatchObject({ id });
		await expect(restoreInstallationBackup(ctx, path), kind).rejects.toMatchObject(reason);
		await failJob(db, later, id, workerId, { retry: true, message: "interrupted" });
		await expect(restoreInstallationBackup(ctx, path), kind).rejects.toMatchObject(reason);
		const retry = (await getJob(db, id)).runAfter;
		await claimJob(ctx, retry, { workerId, leaseMs: 1 });
		await completeJob(db, retry, id, workerId, null);
		await expect(restoreInstallationBackup(ctx, path), kind).resolves.toMatchObject({
			rows: { person: 0 },
		});
	}
});

it("does not lose a running handler when erasure removes the job before completion", async ({
	onTestFinished,
}) => {
	const runtime = await createTestRuntime();
	onTestFinished(() => runtime.dispose());
	const { ctx } = runtime;
	const path = join(runtime.dataDir, "empty.zip");
	await writeInstallationBackup(ctx, createWriteStream(path));
	const other = await openSecondDatabase(runtime.dataDir);
	onTestFinished(() => other.close());
	const hold = new Hold(readsTable("person"));
	const worker = createJobWorker(
		ctx,
		duplicateScanHandlers({ ...ctx, db: ctx.db.withPlugin(hold) }),
	);
	await worker.idle(); // Finish the first hourly prune before holding the scan.
	const { id } = await startDuplicateScan(ctx);
	const work = worker.idle();
	await hold.reached;
	try {
		await ctx.db.deleteFrom("job").where("id", "=", id).execute();
		await expect(restoreInstallationBackup({ ...ctx, db: other.db }, path)).rejects.toMatchObject(
			refusal("people.duplicates"),
		);
	} finally {
		hold.release();
		await work;
		await worker.stop();
	}
	await restoreInstallationBackup(ctx, path);
});

const checks: [string, string, (ctx: AppContext) => Promise<unknown>][] = [
	["scheduled", "setting", (ctx) => scheduledBackups(ctx).run()],
	["google_daily", "setting", dailySend],
	["sweep", "blob", sweepUnreferencedBlobs],
	["reconcile", "card", reconcileCards],
];

it.each(checks)(
	"refuses restore during %s on another connection and allows it after completion",
	async (kind, table, run) => {
		const runtime = await createTestRuntime();
		const { ctx } = runtime;
		const other = await openSecondDatabase(runtime.dataDir);
		const path = join(runtime.dataDir, "empty.zip");
		await writeInstallationBackup(ctx, createWriteStream(path));
		const hold = new Hold(readsTable(table));
		const check = run({ ...ctx, db: other.db.withPlugin(hold) });
		try {
			await hold.reached;
			await expect(restoreInstallationBackup(ctx, path)).rejects.toMatchObject(refusal(kind));
			hold.release();
			await check;
			await restoreInstallationBackup(ctx, path);
		} finally {
			hold.release();
			await check;
			await other.close();
			await runtime.dispose();
		}
	},
);

it("holds off jobs, checks and a second restore during upload and resumes after success or failure", async ({
	onTestFinished,
}) => {
	const runtime = await createTestRuntime();
	onTestFinished(() => runtime.dispose());
	const { ctx } = runtime;
	const { db } = ctx;
	const path = join(runtime.dataDir, "empty.zip");
	await writeInstallationBackup(ctx, createWriteStream(path));
	const other = await openSecondDatabase(runtime.dataDir);
	onTestFinished(() => other.close());
	const sibling = { ...ctx, db: other.db };
	const restore = () => restoreInstallationBackup(sibling, path);
	const client = await signedInApp(runtime);
	for (const fail of [true, false]) {
		const hold = new Hold(readsTable("person"));
		const abort = new AbortController();
		const restoring = restoreInstallationBackup({ ...ctx, db: db.withPlugin(hold) }, path, {
			signal: abort.signal,
		});
		await hold.reached;
		try {
			await expect(restore()).rejects.toMatchObject(refusal("restore"));
			for (const kind of kinds)
				await expect(
					enqueueJob(other.db, ctx.now().toISOString(), { kind, payload: null }),
				).rejects.toMatchObject(refusal("restore"));
			await expect(
				enqueueNewJobs(other.db, ctx.now().toISOString(), [
					{ kind: "card.read", payload: null, dedupeKey: "test-read" },
				]),
			).rejects.toMatchObject(refusal("restore"));
			for (const [, , run] of checks)
				await expect(run(sibling)).rejects.toMatchObject(refusal("restore"));
			const upload = await client.request("/api/cards", { method: "POST" });
			expect(upload.status).toBe(409);
			expect(await upload.json()).toMatchObject({ error: refusal("restore") });
		} finally {
			if (fail) abort.abort();
			hold.release();
			if (fail) await expect(restoring).rejects.toMatchObject({ code: "bad_request" });
			else await restoring;
		}
		const starting = startDuplicateScan(sibling);
		await expect(starting).resolves.toHaveProperty("id");
		const scan = await starting;
		const worker = createJobWorker(sibling, duplicateScanHandlers(sibling));
		await worker.idle();
		await worker.stop();
		expect((await getJob(db, scan.id)).status).toBe("done");
		for (const [, , run] of checks) await run(sibling);
	}
});

it("skips the scheduled timer during restore and writes on its next tick", async ({
	onTestFinished,
}) => {
	const runtime = await createTestRuntime();
	onTestFinished(() => runtime.dispose());
	const { ctx } = runtime;
	await configureSchedule(ctx, {
		enabled: true,
		includePhotos: false,
		retentionAccepted: true,
		base: null,
	});
	const path = join(runtime.dataDir, "timer.zip");
	await writeInstallationBackup(ctx, createWriteStream(path));
	const hold = new Hold(readsTable("person"));
	const schedule = scheduledBackups(ctx);
	const check = vi.spyOn(ctx.log, "warn");
	const restoring = restoreInstallationBackup({ ...ctx, db: ctx.db.withPlugin(hold) }, path);
	await hold.reached;
	try {
		schedule.start(1, 100);
		await vi.waitFor(() => expect(check).toHaveBeenCalledWith("Could not check scheduled backups"));
		expect((await schedule.status()).lastAttempt).toBeUndefined();
	} finally {
		hold.release();
		await restoring;
		check.mockRestore();
	}
	await vi.waitFor(async () => expect((await schedule.status()).backups).toHaveLength(1), {
		timeout: 10000,
	});
	await schedule.stop();
});

it.for(["prune", "expiry"])(
	"does not let %s delete history during restore",
	async (kind, { onTestFinished }) => {
		const runtime = await createTestRuntime();
		onTestFinished(() => runtime.dispose());
		const { ctx } = runtime;
		const path = join(runtime.dataDir, "clean.zip");
		await writeInstallationBackup(ctx, createWriteStream(path));
		const at = new Date(0).toISOString();
		const { id } = await enqueueJob(ctx.db, at, { kind: "card.compare", payload: null });
		await claimJob(ctx, at, { workerId: "r", leaseMs: 1 });
		await failJob(ctx.db, at, id, "r", { message: "cancelled", retry: false });
		const run = async (target = ctx) => {
			if (kind === "expiry") await watchComparisonExpiry(target)();
			else {
				const worker = createJobWorker(target, duplicateScanHandlers(target));
				await worker.idle();
				await worker.stop();
			}
		};
		const hold = new Hold(readsTable("person"));
		const restoring = restoreInstallationBackup({ ...ctx, db: ctx.db.withPlugin(hold) }, path);
		await hold.reached;
		try {
			await run();
			await expect(getJob(ctx.db, id)).resolves.toMatchObject({ status: "failed" });
		} finally {
			hold.release();
			await restoring;
		}
		const other = await openSecondDatabase(runtime.dataDir);
		onTestFinished(() => other.close());
		const removing = new Hold(DeleteQueryNode.is);
		const cleanup = run({ ...ctx, db: other.db.withPlugin(removing) });
		await removing.reached;
		try {
			await expect(restoreInstallationBackup(ctx, path)).rejects.toMatchObject(refusal(kind));
		} finally {
			removing.release();
			await cleanup;
		}
		await expect(getJob(ctx.db, id)).rejects.toMatchObject({ code: "not_found" });
		await restoreInstallationBackup(ctx, path);
	},
);

it("lets a wallet preview sit idle but excludes apply until cancellation finishes", async ({
	onTestFinished,
}) => {
	const runtime = await createTestRuntime();
	onTestFinished(() => runtime.dispose());
	const { ctx } = runtime;
	const path = join(runtime.dataDir, "clean.zip");
	await writeInstallationBackup(ctx, createWriteStream(path));
	const { request } = await signedInApp(runtime);
	const body = new FormData();
	body.set("file", new File([JSON.stringify([{ fn: "Example Contact" }])], "contacts.json"));
	const preview = await request("/api/import/wallet/preview", { method: "POST", body });
	expect(preview.status).toBe(200);
	const { token, digest } = walletPreviewSchema.parse(await preview.json());
	const url = `/api/import/wallet/${token}/apply?digest=${digest}`;
	const start = () =>
		request(url, { method: "POST", body: JSON.stringify({ rest: "suggested", decisions: [] }) });
	const hold = new Hold(readsTable("person"));
	const restoring = restoreInstallationBackup({ ...ctx, db: ctx.db.withPlugin(hold) }, path);
	await hold.reached;
	try {
		expect(await (await start()).json()).toMatchObject({ error: refusal("restore") });
	} finally {
		hold.release();
		await restoring;
	}
	const apply = wallet.applyWallet;
	let resume!: () => void;
	const wait = new Promise<void>((resolve) => {
		resume = resolve;
	});
	using running = vi.spyOn(wallet, "applyWallet").mockImplementationOnce(async (...args) => {
		await wait;
		return apply(...args);
	});
	try {
		expect((await start()).status).toBe(202);
		expect(running).toHaveBeenCalledOnce();
		await expect(restoreInstallationBackup(ctx, path)).rejects.toMatchObject(refusal("wallet"));
		expect(await (await request(url, { method: "DELETE" })).json()).toMatchObject({
			state: "cancelling",
		});
		await expect(restoreInstallationBackup(ctx, path)).rejects.toMatchObject(refusal("wallet"));
	} finally {
		resume();
		await running.mock.results[0]?.value;
	}
	await vi.waitFor(async () =>
		expect(
			await ctx.db
				.selectFrom("auth_secret")
				.select("key")
				.where("key", "like", "maintenance:%")
				.execute(),
		).toEqual([]),
	);
	await restoreInstallationBackup(ctx, path);
});

it("pauses worker claims until restore releases the installation", async ({ onTestFinished }) => {
	const runtime = await createTestRuntime();
	onTestFinished(() => runtime.dispose());
	const { ctx } = runtime;
	const path = join(runtime.dataDir, "empty.zip");
	await writeInstallationBackup(ctx, createWriteStream(path));
	const { id } = await startDuplicateScan(ctx);
	await ctx.db.updateTable("job").set({ status: "done" }).where("id", "=", id).execute();
	const hold = new Hold(readsTable("person"));
	const restoring = restoreInstallationBackup({ ...ctx, db: ctx.db.withPlugin(hold) }, path);
	await hold.reached;
	const worker = createJobWorker(ctx, duplicateScanHandlers(ctx));
	onTestFinished(() => worker.stop());
	try {
		// Simulate a writer from a previous release bypassing admission.
		await ctx.db.updateTable("job").set({ status: "queued" }).where("id", "=", id).execute();
		await worker.idle();
		expect(await getJob(ctx.db, id)).toMatchObject({ status: "queued", attempts: 0 });
	} finally {
		hold.release();
		await restoring;
	}
	await worker.idle();
	expect(await getJob(ctx.db, id)).toMatchObject({ status: "done", attempts: 1 });
});

it("keeps event authorization read-only through restore and resumes timestamp updates", async ({
	onTestFinished,
}) => {
	const runtime = await createTestRuntime();
	onTestFinished(() => runtime.dispose());
	const { ctx } = runtime;
	const path = join(runtime.dataDir, "empty.zip");
	await writeInstallationBackup(ctx, createWriteStream(path));
	const at = ctx.now().toISOString();
	const later = new Date(Date.parse(at) + 3600000).toISOString();
	const session = await createSession(ctx.db, at, "browser");
	const expired = await createSession(ctx.db, new Date(0).toISOString(), "old");
	const api = await createApiToken(ctx.db, at, { name: "reader", scope: "read" });
	const hold = new Hold(readsTable("person"));
	const restoring = restoreInstallationBackup({ ...ctx, db: ctx.db.withPlugin(hold) }, path);
	await hold.reached;
	try {
		expect(await findSession(ctx.db, later, expired.token)).toBeNull();
		expect(await ctx.db.selectFrom("session").select("id_hash").execute()).toHaveLength(2);
		expect(await findSession(ctx.db, later, session.token)).toMatchObject({ lastSeenAt: at });
		expect(await findApiToken(ctx.db, later, api.token)).toMatchObject({ lastUsedAt: null });
	} finally {
		hold.release();
		await restoring;
	}
	expect(await findSession(ctx.db, later, session.token)).toMatchObject({ lastSeenAt: later });
	expect(await findApiToken(ctx.db, later, api.token)).toMatchObject({ lastUsedAt: later });
});

it("rechecks work admitted after the unlocked restore preflight", async ({ onTestFinished }) => {
	const runtime = await createTestRuntime();
	onTestFinished(() => runtime.dispose());
	const { ctx } = runtime;
	const path = join(runtime.dataDir, "clean.zip");
	await writeInstallationBackup(ctx, createWriteStream(path));
	const hold = new Hold(readsTable("auth_secret"));
	const restoring = restoreInstallationBackup({ ...ctx, db: ctx.db.withPlugin(hold) }, path);
	await hold.reached;
	try {
		await startDuplicateScan(ctx);
	} finally {
		hold.release();
	}
	await expect(restoring).rejects.toMatchObject(refusal("people.duplicates"));
});

it.for(["deleted", "reassigned", "reclaimed"])(
	"drops a claim %s before the worker receives it",
	async (change, { onTestFinished }) => {
		const runtime = await createTestRuntime();
		onTestFinished(() => runtime.dispose());
		const { ctx } = runtime;
		const { id } = await startDuplicateScan(ctx);
		const hold = new Hold(
			(node) => node.kind === "UpdateQueryNode" && node.returning !== undefined,
		);
		const scan = duplicateScanHandlers(ctx)["people.duplicates"];
		expect.assert(scan);
		const observed = vi.fn(scan);
		const worker = createJobWorker(
			{ ...ctx, db: ctx.db.withPlugin(hold) },
			{ "people.duplicates": observed },
		);
		const pending = worker.idle();
		await hold.reached;
		try {
			if (change === "deleted") {
				await ctx.db.deleteFrom("job").where("id", "=", id).execute();
			} else {
				// A handoff changes the owner but preserves the attempt number.
				// An expired lease can give the same worker ID a later attempt.
				const later = new Date(ctx.now().getTime() + 120_000).toISOString();
				const handoff = change === "reassigned";
				if (handoff) await releaseJob(ctx.db, later, id, worker.workerId);
				const next = await claimJob(ctx, later, {
					workerId: handoff ? "next-worker" : worker.workerId,
					leaseMs: 60_000,
				});
				expect(next).toMatchObject({ id, attempts: handoff ? 1 : 2 });
			}
		} finally {
			hold.release();
			await pending;
			await worker.stop();
		}
		expect(observed).not.toHaveBeenCalled();
	},
);

it("refuses restore before a background phone upload has saved a card", async ({
	onTestFinished,
}) => {
	const runtime = await createTestRuntime();
	onTestFinished(() => runtime.dispose());
	const { ctx } = runtime;
	const path = join(runtime.dataDir, "clean.zip");
	await writeInstallationBackup(ctx, createWriteStream(path));
	const { request } = await signedInApp(runtime);
	const hold = new Hold(readsTable("capture_key"));
	const reader = await signedInApp({ ...runtime, ctx: { ...ctx, db: ctx.db.withPlugin(hold) } });
	const body = new FormData();
	body.set("clientKey", "offline-phone-upload");
	body.set("front", new File([new Uint8Array([0])], "invalid.jpg", { type: "image/jpeg" }));
	const uploading = reader.request("/api/cards", { method: "POST", body });
	await Promise.race([
		hold.reached,
		uploading.then(() => {
			throw new Error("Upload ended before checking the capture key");
		}),
	]);
	try {
		const result = await request("/api/backup/restore", { method: "POST" });
		expect(await result.json()).toMatchObject({ error: refusal("capture") });
	} finally {
		hold.release();
		await uploading;
	}
	await restoreInstallationBackup(ctx, path);
});

it("recovers abandoned reservations on restart and preserves live and foreign owners", async ({
	onTestFinished,
}) => {
	let runtime = await createTestRuntime();
	onTestFinished(() => runtime.dispose());
	const { db } = runtime.ctx;
	await maintenance.reserveWork(db, "restore");
	const marker = await db
		.selectFrom("auth_secret")
		.selectAll()
		.where("value_json", "=", "restore")
		.executeTakeFirstOrThrow();
	const dead = marker.key.replace(`:${process.pid}:`, ":2147483647:");
	expect(dead).not.toBe(marker.key);
	const foreign = dead.replace(/^maintenance:[^:]+:/, "maintenance:foreign:");
	const invalid = dead.replace(":2147483647:", ":0:");
	await db
		.insertInto("auth_secret")
		.values([dead, foreign, invalid].map((key) => ({ ...marker, key })))
		.execute();
	runtime = await runtime.reopen();
	const rows = await runtime.ctx.db
		.selectFrom("auth_secret")
		.select("key")
		.where("value_json", "=", "restore")
		.execute();
	expect(rows.map((row) => row.key).sort()).toEqual([marker.key, foreign, invalid].sort());
	await expect(startDuplicateScan(runtime.ctx)).rejects.toMatchObject(refusal("restore"));
});

it("leaves interrupted Google creates pending when a retry is refused during restore", async ({
	onTestFinished,
}) => {
	const runtime = await createTestRuntime();
	onTestFinished(() => runtime.dispose());
	const { ctx } = runtime;
	const at = ctx.now().toISOString();
	const email = "example@example.test";
	await writeSetting(ctx.db, at, "googleAuth", {
		email,
		refreshEncrypted: encryptSecret(ctx.masterKey, "local-test-token"),
		clientEncrypted: null,
		reconnect: false,
	});
	await writeSetting(ctx.db, at, "googleRun", {
		generation: 0,
		pending: 1,
		linkEmail: email,
		last: null,
	});
	const path = join(runtime.dataDir, "pending.zip");
	await writeInstallationBackup(ctx, createWriteStream(path));
	const hold = new Hold(readsTable("person"));
	const restoring = restoreInstallationBackup({ ...ctx, db: ctx.db.withPlugin(hold) }, path);
	await hold.reached;
	try {
		await expect(queueSend(ctx, true)).rejects.toMatchObject(refusal("restore"));
		expect(await readSetting(ctx.db, "googleRun")).toMatchObject({ pending: 1 });
	} finally {
		hold.release();
		await restoring;
	}
	await expect(queueSend(ctx, true)).resolves.toMatchObject({ created: true });
	expect(await readSetting(ctx.db, "googleRun")).toMatchObject({ pending: 0 });
});

it("publishes wallet completion only after releasing the reservation", async ({
	onTestFinished,
}) => {
	const runtime = await createTestRuntime();
	onTestFinished(() => runtime.dispose());
	const hold = new Hold(
		(node) => DeleteQueryNode.is(node) && JSON.stringify(node.where).includes("maintenance:"),
	);
	const { ctx } = runtime;
	const { request } = await signedInApp({
		...runtime,
		ctx: { ...ctx, db: ctx.db.withPlugin(hold) },
	});
	const body = new FormData();
	body.set("file", new File([JSON.stringify([{ fn: "Example Contact" }])], "contacts.json"));
	const preview = await request("/api/import/wallet/preview", { method: "POST", body });
	const { token, digest } = walletPreviewSchema.parse(await preview.json());
	const url = `/api/import/wallet/${token}/apply?digest=${digest}`;
	const start = (expectedRun: number) =>
		request(url, {
			method: "POST",
			body: JSON.stringify({ expectedRun, rest: "skip", decisions: [] }),
		});
	expect((await start(0)).status).toBe(202);
	await hold.reached;
	try {
		expect(await (await request(url)).json()).toMatchObject({ state: "running" });
	} finally {
		hold.release();
	}
	await vi.waitFor(async () =>
		expect(await (await request(url)).json()).toMatchObject({ state: "done" }),
	);
	expect((await start(1)).status).toBe(202);
});

it("keeps picture sweeps in request order even if the first reservation is slow", async ({
	onTestFinished,
}) => {
	const runtime = await createTestRuntime();
	onTestFinished(() => runtime.dispose());
	const { ctx } = runtime;
	const order: string[] = [];
	const sweep = (name: string) =>
		sweepUnreferencedBlobs({
			...ctx,
			now: () => {
				order.push(name);
				return ctx.now();
			},
		});
	// Model the first caller receiving its admission after the second caller.
	let resume!: () => void;
	const delayed = new Promise<void>((resolve) => {
		resume = resolve;
	});
	const admit = maintenance.withWork;
	using reservations = vi
		.spyOn(maintenance, "withWork")
		.mockImplementationOnce(async (...args) => {
			await delayed;
			return admit(...args);
		})
		.mockImplementationOnce((db, kind, run) =>
			admit(db, kind, () => {
				resume();
				return run();
			}),
		);
	await Promise.all([sweep("timer"), sweep("backup")]);
	expect(reservations).toHaveBeenCalledTimes(2);
	expect(order).toEqual(["timer", "backup"]);
});
