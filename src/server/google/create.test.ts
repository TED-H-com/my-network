import { once } from "node:events";
import { Worker } from "node:worker_threads";
import { DeleteQueryNode, TableNode } from "kysely";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { googleFixture } from "../../../test/helpers/google.ts";
import { person } from "../../../test/helpers/people.ts";
import { TEST_DIALECT } from "../../../test/helpers/runtime.ts";
import { Hold } from "../../../test/helpers/staging.ts";
import { waitFor } from "../../../tools/mock-upstream/testkit.ts";
import { AppError } from "../../shared/errors.ts";
import { savePerson } from "../domain/people.ts";
import * as settings from "../domain/settings.ts";
import { getJob } from "../jobs/queue.ts";
import { googleStatus, googleWorker, queueSend } from "./jobs.ts";
import { startOverGoogle } from "./sync.ts";

const google = googleFixture();
const createPath = "/v1/people:batchCreateContacts";
const creates = () => google().control.requests.filter((r) => r.path === createPath);
const links = () => google().ctx.db.selectFrom("google_link").selectAll().execute();
const run = () => settings.readSetting(google().ctx.db, "googleRun");

beforeEach(async () => {
	const { ctx, connect } = google();
	await connect();
	for (const latin of ["David Wang", "Alice Lin", "Sam Lee"]) {
		await savePerson(ctx, null, { edit: person({ latin }), baseUpdatedAt: null }, "owner");
	}
});
afterEach(() => {
	vi.restoreAllMocks();
});

async function send() {
	const { ctx } = google();
	const { id } = await queueSend(ctx);
	await googleWorker(ctx).idle();
	const job = await getJob(ctx.db, id);
	expect(job.status, job.lastError).toBe("done");
	return job.result;
}

// Hold the emulator's actual reply between the Google mutation and the local write.
function onCreate(answer: (response: Response) => Promise<Response>) {
	const fetch = globalThis.fetch;
	const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (...args) => {
		const response = await fetch(...args);
		if (new URL(response.url).pathname !== createPath) return response;
		spy.mockRestore();
		return answer(response);
	});
}

const entry = z.object({ person: z.looseObject({ resourceName: z.string() }) });
const batch = z.object({ createdPeople: z.tuple([entry, entry, entry]) });

it("clears pending on HTTP 400 and accepts the next plain send", async () => {
	const { control } = google();
	control.enqueue({}, {}, { status: 400 });
	expect(await send()).toMatchObject({ created: 0, failed: 3, httpStatus: 400 });
	expect(await run()).toMatchObject({
		pending: 0,
		last: { created: 0, failed: 3, httpStatus: 400 },
	});
	expect(control.google.contacts.size).toBe(0);
	expect(creates()).toHaveLength(1);
	expect(await send()).toMatchObject({ created: 3, failed: 0 });
	expect(control.google.contacts.size).toBe(3);
});

it("keeps the whole batch pending on HTTP 500", async () => {
	const { ctx, control } = google();
	control.enqueue({}, {}, { status: 500 });
	expect(await send()).toMatchObject({ created: 0, failed: 3, httpStatus: 500 });
	expect(await run()).toMatchObject({ pending: 3 });
	expect(creates()).toHaveLength(1);
	await expect(queueSend(ctx)).rejects.toMatchObject({ code: "conflict" });
});

it("links successful entries and retries only the entry with an explicit error", async () => {
	const { ctx, control } = google();
	const people = await ctx.db.selectFrom("person").select("id").orderBy("id").execute();
	onCreate(async (response) => {
		const [first, second, third] = batch.parse(await response.json()).createdPeople;
		control.google.deleteContact(second.person.resourceName);
		const refused = { status: { code: 3, message: "INVALID_ARGUMENT" } };
		return Response.json({ createdPeople: [first, refused, third] });
	});
	expect(await send()).toMatchObject({ created: 2, failed: 1, error: "upstream_failed" });
	expect(await run()).toMatchObject({ pending: 0 });
	expect((await links()).map((l) => l.person_id).sort()).toEqual([people[0]?.id, people[2]?.id]);
	expect(await send()).toMatchObject({ created: 1, unchanged: 2, failed: 0 });
	expect(control.google.contacts.size).toBe(3);
});

it("keeps unreadable entries pending even with a success status or a malformed person", async () => {
	onCreate(async (response) => {
		const [, , third] = batch.parse(await response.json()).createdPeople;
		return Response.json({
			createdPeople: [{ status: { code: 0 } }, { status: { code: 3 }, person: {} }, third],
		});
	});
	expect(await send()).toMatchObject({ created: 1, failed: 2 });
	expect(await links()).toHaveLength(1);
	expect(await run()).toMatchObject({ pending: 2 });
});

it("keeps every create pending when the response length is wrong", async () => {
	onCreate(async (response) => {
		const { createdPeople } = batch.parse(await response.json());
		return Response.json({ createdPeople: createdPeople.slice(1) });
	});
	expect(await send()).toMatchObject({ created: 0, failed: 3 });
	expect(await links()).toHaveLength(0);
	expect(await run()).toMatchObject({ pending: 3 });
});

it("leaves a start over intact when Google answers the old account's create", async () => {
	const { ctx, control } = google();
	const warning = vi.spyOn(ctx.log, "warn");
	onCreate(async (response) => {
		const auth = await settings.readSetting(ctx.db, "googleAuth");
		const email = "new@example.com";
		await settings.writeSetting(ctx.db, ctx.now().toISOString(), "googleAuth", { ...auth, email });
		await startOverGoogle(ctx, { email, linkEmail: control.google.email });
		return response;
	});
	expect(await send()).toMatchObject({ cancelled: true, created: 0 });
	expect(control.google.contacts.size).toBe(3);
	expect(await links()).toHaveLength(0);
	expect(await run()).toEqual({ linkEmail: null, last: null, pending: 0 });
	expect(warning).toHaveBeenCalledWith(expect.stringContaining("Google account changed"));
});

// Fail after the real inserts and settings write, before the transaction can commit.
function interruptLinks(times: number) {
	const { ctx } = google();
	const write = settings.writeSetting;
	let attempts = 0;
	vi.spyOn(settings, "writeSetting").mockImplementation(async (db, at, key, value) => {
		await write(db, at, key, value);
		if (db !== ctx.db && key === "googleRun" && "last" in value && value.last?.created === 3) {
			if (++attempts <= times) throw new AppError("busy", "Writer unavailable");
		}
	});
	return () => attempts;
}

it("counts rolled back links as failed after exhausting local retries", async () => {
	const attempts = interruptLinks(5);
	expect(await send()).toMatchObject({ created: 0, failed: 3, error: "busy" });
	expect(attempts()).toBe(5);
	expect(await links()).toHaveLength(0);
	expect(await run()).toMatchObject({ pending: 3, last: { created: 0, failed: 3 } });
	expect(creates()).toHaveLength(1);
	expect(google().control.google.contacts.size).toBe(3);
});

it.each([1, 2])(
	"makes one last link attempt on shutdown with %i transient failures",
	async (failures) => {
		const { ctx } = google();
		const worker = googleWorker(ctx);
		const attempts = interruptLinks(failures);
		await queueSend(ctx);
		worker.start();
		await waitFor(() => attempts() === 1);
		await worker.stop();
		expect(attempts()).toBe(2);
		const created = failures === 1 ? 3 : 0;
		expect(await run()).toMatchObject({ pending: 3 - created, last: { created, failed: 0 } });
		expect(await links()).toHaveLength(created);
		expect(creates()).toHaveLength(1);
	},
);

describe.runIf(TEST_DIALECT === "sqlite")("concurrent SQLite writer", () => {
	// better-sqlite3 blocks this thread during BEGIN IMMEDIATE. The writer must
	// be able to release its lock independently of the test's event loop.
	async function lockFor(ms: number) {
		const worker = new Worker(
			`const { parentPort, workerData } = require("node:worker_threads");
			const db = require("better-sqlite3")(workerData.path, { fileMustExist: true });
			db.exec("BEGIN IMMEDIATE");
			parentPort.postMessage("locked");
			setTimeout(() => {
				db.exec("COMMIT");
				db.close();
			}, workerData.ms);`,
			{ eval: true, workerData: { path: google().ctx.databaseLocation, ms } },
		);
		await once(worker, "message");
	}

	it.each([1500, 6000])("saves one create across a %i ms write lock", async (ms) => {
		const { ctx, control } = google();
		// A deferred transaction can eventually succeed by retrying a short lock.
		// BEGIN IMMEDIATE must wait before even reading the pending marker.
		let pendingReads = 0;
		const read = settings.readSetting;
		vi.spyOn(settings, "readSetting").mockImplementation(async (db, key) => {
			const state = await read(db, key);
			if (key === "googleRun" && "pending" in state && state.pending) pendingReads++;
			return state;
		});
		onCreate(async (response) => {
			await lockFor(ms);
			return response;
		});
		expect(await send()).toMatchObject({ created: 3, failed: 0 });
		expect(pendingReads).toBe(1);
		expect(await run()).toMatchObject({ pending: 0, last: { created: 3, failed: 0 } });
		expect(await links()).toHaveLength(3);
		expect(await send()).toMatchObject({ created: 0, unchanged: 3, failed: 0 });
		expect(creates()).toHaveLength(1);
		expect(control.google.contacts.size).toBe(3);
		expect((await googleStatus(ctx)).pending).toBe(0);
	});

	async function mismatch() {
		const { ctx, control } = google();
		const linkEmail = "previous@example.com";
		await settings.writeSetting(ctx.db, ctx.now().toISOString(), "googleRun", {
			linkEmail,
			last: null,
			pending: 3,
		});
		return { email: control.google.email, linkEmail };
	}

	it("waits for a writer before reading the account for start over", async () => {
		const confirmed = await mismatch();
		await lockFor(400);
		await startOverGoogle(google().ctx, confirmed);
		expect(await run()).toEqual({ linkEmail: null, last: null, pending: 0 });
	});

	it("waits for a writer after releasing the lease to record a failed job", async () => {
		const { ctx } = google();
		const { id } = await queueSend(ctx);
		const { linkEmail } = await mismatch();
		const release = new Hold((node) => {
			if (!DeleteQueryNode.is(node)) return false;
			const table = node.from.froms[0];
			return !!table && TableNode.is(table) && table.table.identifier.name === "auth_secret";
		});
		const work = googleWorker({ ...ctx, db: ctx.db.withPlugin(release) }).idle();
		await release.reached;
		await lockFor(400);
		release.release();
		await work;
		expect(await getJob(ctx.db, id)).toMatchObject({ status: "failed" });
		expect(await run()).toMatchObject({
			pending: 3,
			linkEmail,
			last: { jobId: id, error: "conflict" },
		});
	});
});
