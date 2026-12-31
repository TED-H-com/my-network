import {
	DeleteQueryBuilder,
	type DeleteResult,
	sql,
	UpdateQueryBuilder,
	type UpdateResult,
} from "kysely";
import { afterEach, expect, it, vi } from "vitest";
import { googleFixture } from "../../../test/helpers/google.ts";
import { identity, person } from "../../../test/helpers/people.ts";
import { TEST_DIALECT } from "../../../test/helpers/runtime.ts";
import { held, rejection, waitFor } from "../../../tools/mock-upstream/testkit.ts";
import { AppError } from "../../shared/errors.ts";
import { googleBusyMessage } from "../../shared/google.ts";
import { transientWriteError } from "../db/errors.ts";
import type { Database } from "../db/schema.ts";
import { mergeIdentities } from "../domain/merge.ts";
import { savePerson } from "../domain/people.ts";
import { readSetting, writeSetting } from "../domain/settings.ts";
import { createTag } from "../domain/tags.ts";
import { toAppError } from "../http/errors.ts";
import { getJob } from "../jobs/queue.ts";
import { googleStatus, googleWorker, queueSend } from "./jobs.ts";
import { currentGoogleLease } from "./lease.ts";
import { exclusiveGoogle } from "./sync.ts";

const google = googleFixture();
const busy = { code: "busy", message: googleBusyMessage, details: { reason: "google_busy" } };
const leaseRow = () =>
	google()
		.ctx.db.selectFrom("auth_secret")
		.selectAll()
		.where("key", "=", "google_busy")
		.executeTakeFirstOrThrow();

afterEach(() => {
	vi.restoreAllMocks();
	vi.useRealTimers();
});

async function prepareSend() {
	const { ctx, connect } = google();
	await connect();
	const edit = person({ latin: "David Wang" });
	await savePerson(ctx, null, { edit, baseUpdatedAt: null }, "owner");
	return queueSend(ctx);
}

// Keep the second operation open across the old holder's cleanup.
async function takeOver(work: () => Promise<void>) {
	const { ctx, advance } = google();
	const previous = await leaseRow();
	advance(45_001);
	const takenAt = ctx.now();
	await exclusiveGoogle({ ...ctx, now: () => takenAt }, async () => {
		const current = await leaseRow();
		expect(current.value_json).not.toBe(previous.value_json);
		advance(1);
		await work();
		expect(await leaseRow()).toEqual(current);
	});
}

it.each(["heartbeat", "before the write"])(
	"stops a send after takeover during a read (%s)",
	async (when) => {
		const { ctx, control } = google();
		const { id } = await prepareSend();
		// Exercise the final failure record without waiting for the worker's retries.
		await ctx.db.updateTable("job").set({ max_attempts: 1 }).where("id", "=", id).execute();
		const heartbeat = when === "heartbeat";
		control.enqueue({}, { hold: "groups" });
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
		const done = googleWorker(ctx).idle();
		await held(control, "groups");
		const read = control.requests.at(-1);
		expect(read?.path).toBe("/v1/contactGroups");
		const count = control.requests.length;
		await takeOver(async () => {
			if (heartbeat) await vi.advanceTimersByTimeAsync(10_000);
			else control.release("groups");
			await done;
			if (heartbeat) await waitFor(() => !!read?.abandoned);
			else expect(read?.responseStatus).toBe(200);
			expect(control.requests).toHaveLength(count);
			expect(await getJob(ctx.db, id)).toMatchObject({ status: "failed", lastError: busy.message });
			expect((await googleStatus(ctx)).last).toMatchObject({
				error: busy.code,
				reason: busy.details.reason,
				message: busy.message,
			});
		});
	},
);

it("expires after 30 seconds of failed renewals even if the next write could renew", async () => {
	const { ctx, connect, control } = google();
	const api = await connect();
	await api.authenticate();
	const count = control.requests.length;
	const warn = vi.spyOn(ctx.log, "warn");
	vi.useFakeTimers({
		toFake: ["performance", "setInterval", "clearInterval", "setTimeout", "clearTimeout"],
	});
	await expect(
		exclusiveGoogle(ctx, async () => {
			const renew = vi.spyOn(ctx.db, "updateTable").mockImplementation(() => {
				throw new Error("Writer unavailable");
			});
			await vi.advanceTimersByTimeAsync(29_999);
			expect(renew).toHaveBeenCalledTimes(2);
			expect(warn).toHaveBeenCalledWith("Google lease renewal failed");
			renew.mockRestore();
			await vi.advanceTimersByTimeAsync(1);
			await api.deleteContact("people/c1");
		}),
	).rejects.toMatchObject(busy);
	expect(control.requests).toHaveLength(count);
});

it("extends the deadline on renewal and aborts a read without a worker signal", async () => {
	const { ctx, connect, control } = google();
	const api = await connect();
	// Leave intervals on real time to simulate a stalled heartbeat.
	vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
	await expect(
		exclusiveGoogle(ctx, async () => {
			vi.advanceTimersByTime(20_000);
			await api.authenticate();
			control.enqueue({ delayMs: 50_000 });
			const fetch = vi.spyOn(globalThis, "fetch");
			const read = rejection(api.lookup("people/c1"));
			await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
			const signal = fetch.mock.calls[0]?.[1]?.signal;
			vi.advanceTimersByTime(11_000);
			expect(signal?.aborted).toBe(false);
			vi.advanceTimersByTime(19_000);
			expect(signal?.aborted).toBe(true);
			expect(await read).toMatchObject(busy);
		}),
	).resolves.toBeUndefined();
});

it("refuses a mutation when the ownership check throws", async () => {
	const { ctx, connect, control } = google();
	const api = await connect();
	await api.authenticate();
	const count = control.requests.length;
	vi.spyOn(ctx.db, "updateTable").mockImplementationOnce(() => {
		throw new Error("Writer unavailable");
	});
	await expect(exclusiveGoogle(ctx, () => api.deleteContact("people/c1"))).rejects.toMatchObject(
		busy,
	);
	expect(control.requests).toHaveLength(count);
});

it("does not revive an expired lease before delayed timers run", async () => {
	const { ctx, connect, control } = google();
	const api = await connect();
	await api.authenticate();
	const count = control.requests.length;
	vi.useFakeTimers({ toFake: ["performance"] });
	await expect(
		exclusiveGoogle(ctx, async () => {
			vi.advanceTimersByTime(31_000);
			await api.create([{ names: [{ givenName: "David" }] }]);
		}),
	).rejects.toMatchObject(busy);
	expect(control.requests).toHaveLength(count);
});

it("checks ownership again before retrying a group write", async () => {
	const { ctx, connect, control } = google();
	const api = await connect();
	await api.authenticate();
	const tag = await createTag(ctx, { name: "Friends", category: "relationship" }, "owner");
	control.enqueue({}, { hold: "create-group", status: 503, retryAfterSeconds: 0 });
	const done = rejection(exclusiveGoogle(ctx, () => api.labels([tag.id])));
	const writes = () =>
		control.requests.filter((r) => r.path === "/v1/contactGroups" && r.method === "POST");
	await held(control, "create-group");
	await takeOver(async () => {
		control.release("create-group");
		expect(await done).toMatchObject(busy);
		expect(writes()).toHaveLength(1);
	});
});

it("records an in-flight update in the baseline after losing the lease", async () => {
	const { ctx, control } = google();
	await prepareSend();
	const worker = googleWorker(ctx);
	await worker.idle();
	const link = () => ctx.db.selectFrom("google_link").selectAll().executeTakeFirstOrThrow();
	const before = await link();
	await ctx.db.updateTable("person").set({ note: "Call on Friday" }).execute();
	const { id } = await queueSend(ctx);
	control.enqueue({}, {}, {}, { hold: "update" });
	vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
	const done = worker.idle();
	await held(control, "update");
	expect(control.requests.at(-1)?.path).toBe("/v1/people:batchUpdateContacts");
	await takeOver(async () => {
		// On Postgres the renewal can still be awaiting its query after the interval fires.
		const warning = new Promise<string>((resolve) => {
			vi.spyOn(ctx.log, "warn").mockImplementationOnce(resolve);
		});
		await vi.advanceTimersByTimeAsync(10_000);
		expect(await warning).toBe("Google lease renewal failed");
		control.release("update");
		await done;
		// The run still stops before its own bookkeeping, which could overwrite the new holder's.
		expect((await getJob(ctx.db, id)).lastError).toBe(busy.message);
		expect(control.requests.at(-1)?.responseStatus).toBe(200);
		const after = await link();
		expect(after.etag).not.toBe(before.etag);
		expect(JSON.parse(after.baseline_json)).toMatchObject({
			biographies: { mine: [{ value: "Call on Friday" }], google: [{ value: "Call on Friday" }] },
		});
	});
});

it("returns the result of work that finished after the lease ran out", async () => {
	const { ctx } = google();
	vi.useFakeTimers({ toFake: ["performance"] });
	await expect(
		exclusiveGoogle(ctx, async () => {
			vi.advanceTimersByTime(31_000);
			return "applied";
		}),
	).resolves.toBe("applied");
});

it("counts a renewal from when it was sent", async () => {
	const { ctx, connect } = google();
	const api = await connect();
	await api.authenticate();
	vi.useFakeTimers({ toFake: ["performance"] });
	const execute = UpdateQueryBuilder.prototype.executeTakeFirst;
	await expect(
		exclusiveGoogle(ctx, async () => {
			vi.advanceTimersByTime(25_000);
			// The stored time is taken before the write, so a slow renewal buys less time.
			vi.spyOn(UpdateQueryBuilder.prototype, "executeTakeFirst").mockImplementationOnce(function (
				this: UpdateQueryBuilder<Database, "auth_secret", "auth_secret", UpdateResult>,
			) {
				vi.advanceTimersByTime(4_000);
				return execute.call(this);
			});
			await currentGoogleLease()?.beforeMutation();
			vi.advanceTimersByTime(27_000);
			await api.lookup("people/c1");
		}),
	).rejects.toMatchObject(busy);
});

function failRelease() {
	const execute = DeleteQueryBuilder.prototype.execute;
	// The worker also releases its own maintenance reservations in auth_secret.
	const release = vi.spyOn(DeleteQueryBuilder.prototype, "execute").mockImplementation(function (
		this: DeleteQueryBuilder<Database, "auth_secret", DeleteResult>,
	) {
		if (!this.compile().parameters.includes("google_busy")) return execute.call(this);
		release.mockRestore();
		throw new Error("Writer unavailable");
	});
}

it("preserves the original error when release also fails", async () => {
	const { ctx } = google();
	const failure = new AppError("conflict", "Google accounts changed. Check Settings again.");
	failRelease();
	await expect(exclusiveGoogle(ctx, () => Promise.reject(failure))).rejects.toBe(failure);
});

it("keeps a completed send when release fails and warns once", async () => {
	const { ctx } = google();
	const { id } = await prepareSend();
	const warn = vi.spyOn(ctx.log, "warn");
	failRelease();
	await googleWorker(ctx).idle();
	expect(await getJob(ctx.db, id)).toMatchObject({
		status: "done",
		attempts: 1,
		result: { created: 1 },
	});
	expect(warn).toHaveBeenCalledExactlyOnceWith("Google lease release failed");
	expect(await leaseRow()).toBeDefined();
});

it.skipIf(TEST_DIALECT !== "postgres")(
	"maps a writer lock statement timeout to retryable HTTP busy",
	async () => {
		const { ctx, client } = google();
		const pool = ctx.db;
		await pool.transaction().execute(async () => {
			await pool.connection().execute(async (connection) => {
				await sql`set statement_timeout = '150ms'`.execute(connection);
				try {
					const error = await rejection(connection.transaction().execute(async () => {}));
					expect(error).toMatchObject({ code: "57014" });
					expect(transientWriteError(error, ctx.dialect)).toBe(true);
					const wrapped = new AppError("internal", "Migration failed", {
						cause: new Error("Write failed", { cause: error }),
					});
					expect(toAppError(wrapped).code).toBe("busy");
					expect(transientWriteError(wrapped, ctx.dialect)).toBe(true);
					expect(toAppError(Object.assign(new Error(), { code: "57P01" })).code).toBe("internal");

					ctx.db = connection;
					const response = await client.request("/api/google/disconnect", { method: "POST" });
					expect(response.status).toBe(503);
					expect(response.headers.get("retry-after")).toBe("3");
					expect(await response.json()).toMatchObject({
						error: { code: "busy", details: { retryAfterSeconds: 3 } },
					});
				} finally {
					ctx.db = pool;
					await sql`reset statement_timeout`.execute(connection);
				}
			});
		});
	},
);

it("reports busy on HTTP role undo until the lease is released", async () => {
	const { ctx, client } = google();
	const edit = person(
		{ latin: "Taylor" },
		{ identities: [identity({ latin: "North" }, []), identity({ latin: "South" }, [])] },
	);
	const saved = await savePerson(ctx, null, { edit, baseUpdatedAt: null }, "owner");
	const [kept, other] = saved.identities;
	expect.assert(kept && other);
	const merged = await mergeIdentities(ctx, saved.id, kept.id, other.id, "owner");
	const undo = () =>
		client.request(`/api/people/${saved.id}/identities/${other.id}/unmerge`, {
			method: "POST",
			body: JSON.stringify({ baseUpdatedAt: merged.updatedAt, mergeId: merged.mergeId }),
		});
	await exclusiveGoogle(ctx, async () => {
		const response = await undo();
		expect(response.status).toBe(503);
		expect(await response.json()).toEqual({ error: busy });
	});
	expect((await undo()).status).toBe(200);
});

it("keeps the sync token when reading an older busy message", async () => {
	const { ctx } = google();
	const { id } = await prepareSend();
	await googleWorker(ctx).idle();
	const run = await readSetting(ctx.db, "googleRun");
	expect.assert(run.last);
	await writeSetting(ctx.db, ctx.now().toISOString(), "googleRun", {
		...run,
		syncToken: "position",
		last: {
			...run.last,
			error: "busy",
			reason: "google_busy",
			message: "A Google Contacts send is running. Try again when it finishes.",
		},
	});
	expect(await readSetting(ctx.db, "googleRun")).toMatchObject({
		syncToken: "position",
		last: { jobId: id, reason: "google_busy" },
	});
});
