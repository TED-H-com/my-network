import { once } from "node:events";
import { Worker } from "node:worker_threads";
import { DeleteQueryNode, InsertQueryNode, TableNode } from "kysely";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { googleFixture } from "../../../test/helpers/google.ts";
import { person } from "../../../test/helpers/people.ts";
import { TEST_DIALECT } from "../../../test/helpers/runtime.ts";
import { Hold } from "../../../test/helpers/staging.ts";
import { waitFor } from "../../../tools/mock-upstream/testkit.ts";
import { AppError } from "../../shared/errors.ts";
import { googleBusyMessage } from "../../shared/google.ts";
import { newId } from "../../shared/ids.ts";
import type { Queryable } from "../db/schema.ts";
import * as transactions from "../db/util.ts";
import { archivePerson } from "../domain/lifecycle.ts";
import { mergePeople, undoMergePeople } from "../domain/merge.ts";
import { savePerson } from "../domain/people.ts";
import * as settings from "../domain/settings.ts";
import { getJob } from "../jobs/queue.ts";
import { googleStatus, googleWorker, queueSend } from "./jobs.ts";
import { currentGoogleLease, exclusiveGoogle } from "./lease.ts";
import { startOverGoogle } from "./sync.ts";

const google = googleFixture({ restoreMocks: true });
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

async function send() {
	const { ctx } = google();
	const { id } = await queueSend(ctx);
	await googleWorker(ctx).idle();
	const job = await getJob(ctx.db, id);
	expect(job.status, job.lastError).toBe("done");
	return job.result;
}

// Hold the emulator's actual reply between the Google mutation and the local write.
function onReply(path: string, answer: (response: Response) => Promise<Response>) {
	const fetch = globalThis.fetch;
	const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (...args) => {
		const response = await fetch(...args);
		if (new URL(response.url).pathname !== path) return response;
		spy.mockRestore();
		return answer(response);
	});
}

const onCreate = (answer: (response: Response) => Promise<Response>) => onReply(createPath, answer);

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

async function changeAccount() {
	const { ctx, control } = google();
	const auth = await settings.readSetting(ctx.db, "googleAuth");
	const email = "new@example.com";
	await settings.writeSetting(ctx.db, ctx.now().toISOString(), "googleAuth", { ...auth, email });
	return { email, linkEmail: control.google.email };
}

const resetState = { generation: 1, linkEmail: null, last: null, pending: 0 };

it.each(["success", "lost reply"])(
	"leaves Start over intact after a create (%s)",
	async (outcome) => {
		const { ctx, control } = google();
		const warning = vi.spyOn(ctx.log, "warn");
		onCreate(async (response) => {
			await startOverGoogle(ctx, await changeAccount());
			if (outcome === "lost reply") throw new TypeError("Connection lost");
			return response;
		});
		expect(await send()).toMatchObject({ cancelled: true, created: 0 });
		expect(control.google.contacts.size).toBe(3);
		expect(await links()).toHaveLength(0);
		expect(await run()).toEqual(resetState);
		expect(warning).toHaveBeenCalledWith(expect.stringContaining("Google account changed"));
	},
);

it("keeps a lost reply pending after the emulator committed the create", async () => {
	const { ctx, control } = google();
	onCreate(async () => {
		throw new TypeError("Connection lost");
	});
	expect(await send()).toMatchObject({ created: 0, failed: 3 });
	expect(creates()).toHaveLength(1);
	expect(control.google.contacts.size).toBe(3);
	expect(await run()).toMatchObject({ pending: 3 });
	await expect(queueSend(ctx)).rejects.toMatchObject({ code: "conflict" });
});

it("checks ownership under the link writer lock and honours the queued Start over", async () => {
	const { ctx } = google();
	const warning = vi.spyOn(ctx.log, "warn");
	let reset: Promise<void> | undefined;
	let finished = false;
	let overlap = false;
	let sameWriter = false;
	onCreate(async (response) => {
		const confirmed = await changeAccount();
		const read = settings.readSetting;
		const write = settings.writeSetting;
		const transaction = transactions.writeTransaction;
		// Let the queued reset complete immediately after the link commit.
		vi.spyOn(transactions, "writeTransaction").mockImplementationOnce(async (db, work) => {
			const result = await transaction(db, work);
			await reset;
			return result;
		});
		vi.spyOn(settings, "readSetting").mockImplementation(async (db, key) => {
			const state = await read(db, key);
			if (key === "googleRun" && !reset && "pending" in state && state.pending === 3) {
				vi.spyOn(settings, "writeSetting").mockImplementation(async (writer, at, name, value) => {
					if (name === "googleRun" && "last" in value && value.last?.created === 3)
						sameWriter = writer === db && db !== ctx.db;
					await write(writer, at, name, value);
				});
				reset = startOverGoogle(ctx, confirmed).then(() => {
					finished = true;
				});
				await new Promise((resolve) => setTimeout(resolve, 100));
				overlap = finished;
			}
			return state;
		});
		return response;
	});
	const result = await send();
	await reset;
	expect({ finished, overlap, sameWriter }).toEqual({
		finished: true,
		overlap: false,
		sameWriter: true,
	});
	expect(result).toMatchObject({ cancelled: true });
	expect(warning).toHaveBeenCalledWith(expect.stringContaining("Google account changed"));
	expect(await links()).toHaveLength(0);
	expect(await run()).toEqual(resetState);
});

it("stops before the next batch when Start over runs during a mixed batch", async () => {
	const { ctx } = google();
	await send();
	const row = await ctx.db.selectFrom("person").selectAll().executeTakeFirstOrThrow();
	await ctx.db
		.insertInto("person")
		.values(
			Array.from({ length: 198 }, (_, i) => ({
				...row,
				id: newId(),
				name_latin: `Contact ${i}`,
			})),
		)
		.execute();
	const warning = vi.spyOn(ctx.log, "warn");
	onReply("/v1/people:batchGet", async (response) => {
		await startOverGoogle(ctx, await changeAccount());
		return response;
	});
	expect(await send()).toMatchObject({ cancelled: true });
	expect(creates()).toHaveLength(2);
	expect(warning).toHaveBeenCalledWith(expect.stringContaining("Google account changed"));
	expect(await links()).toHaveLength(0);
	expect(await run()).toEqual(resetState);
});

it("does not rebind an owner reset between preflight and the initial progress write", async () => {
	const { ctx } = google();
	await send();
	const { id } = await queueSend(ctx);
	const read = settings.readSetting;
	const warning = vi.spyOn(ctx.log, "warn");
	const spy = vi.spyOn(settings, "readSetting").mockImplementation(async (db, key) => {
		const state = await read(db, key);
		if (key === "googleOptions") {
			spy.mockRestore();
			await startOverGoogle(ctx, await changeAccount());
		}
		return state;
	});
	await googleWorker(ctx).idle();
	expect(await getJob(ctx.db, id)).toMatchObject({ status: "done", result: { cancelled: true } });
	expect(warning).toHaveBeenCalledWith(expect.stringContaining("Google account changed"));
	expect(await run()).toEqual(resetState);
	expect(creates()).toHaveLength(1);
});

// Complete the competing write after rollback, before the sender starts its retry delay.
function betweenLinkAttempts(work: () => Promise<void>) {
	interruptLinks(1);
	onCreate(async (response) => {
		const transaction = transactions.writeTransaction;
		vi.spyOn(transactions, "writeTransaction").mockImplementationOnce(async (db, save) => {
			try {
				return await transaction(db, save);
			} catch (error) {
				await work();
				throw error;
			}
		});
		return response;
	});
}

it("respects Start over between link attempts", async () => {
	const { ctx } = google();
	const warning = vi.spyOn(ctx.log, "warn");
	betweenLinkAttempts(async () => startOverGoogle(ctx, await changeAccount()));
	expect(await send()).toMatchObject({ cancelled: true, created: 0 });
	expect(await run()).toEqual(resetState);
	expect(await links()).toHaveLength(0);
	expect(warning).toHaveBeenCalledWith(expect.stringContaining("Google account changed"));
});

it("cancels instead of retrying when the new lease holder has started over", async () => {
	const { ctx } = google();
	await send();
	const warning = vi.spyOn(ctx.log, "warn");
	onReply("/v1/people:batchGet", async (response) => {
		await ctx.db.deleteFrom("auth_secret").where("key", "=", "google_busy").execute();
		await exclusiveGoogle(ctx, async () => startOverGoogle(ctx, await changeAccount()));
		await currentGoogleLease()?.beforeMutation();
		return response;
	});
	expect(await send()).toMatchObject({ cancelled: true });
	expect(await run()).toEqual(resetState);
	expect(warning).toHaveBeenCalledWith(expect.stringContaining("Google account changed"));
});

it("keeps both original links across a merge between attempts, Review, undo and resend", async () => {
	const { ctx, control } = google();
	const [kept, merged] = await ctx.db.selectFrom("person").select("id").orderBy("id").execute();
	if (!kept || !merged) throw new Error("Expected two people");
	betweenLinkAttempts(async () => {
		await mergePeople(ctx, kept.id, merged.id, "owner");
	});
	expect(await send()).toMatchObject({ created: 3, failed: 0 });
	expect(await links()).toHaveLength(3);
	expect(await run()).toMatchObject({ pending: 0 });
	expect(await send()).toMatchObject({ created: 0 });
	expect(
		await ctx.db
			.selectFrom("review_item")
			.select("person_id")
			.where("kind", "=", "google_merged")
			.where("status", "=", "open")
			.execute(),
	).toEqual([{ person_id: kept.id }]);
	await undoMergePeople(ctx, merged.id, "owner");
	expect(await send()).toMatchObject({ created: 0, failed: 0 });
	expect(creates()).toHaveLength(1);
	expect(control.google.contacts.size).toBe(3);
});

it("preserves an inherited link and warns about the unlinked new contact", async () => {
	const { ctx, control } = google();
	await send();
	const [original] = await links();
	if (!original) throw new Error("Expected an existing link");
	const kept = await savePerson(
		ctx,
		null,
		{ edit: person({ latin: "Ken Chen" }), baseUpdatedAt: null },
		"owner",
	);
	const warning = vi.spyOn(ctx.log, "warn");
	onCreate(async (response) => {
		await mergePeople(ctx, kept.id, original.person_id, "owner");
		return response;
	});
	expect(await send()).toMatchObject({ created: 0, failed: 1 });
	expect(await links()).toContainEqual(
		expect.objectContaining({
			person_id: kept.id,
			resource_name: original.resource_name,
		}),
	);
	expect(control.google.contacts.size).toBe(4);
	expect(await run()).toMatchObject({ pending: 1 });
	expect(warning).toHaveBeenCalledWith(expect.stringContaining("could not be linked"));
	await expect(queueSend(ctx)).rejects.toMatchObject({ code: "conflict" });
});

it("recognizes the same links after losing a commit acknowledgement", async () => {
	const { ctx } = google();
	const warning = vi.spyOn(ctx.log, "warn");
	onCreate(async (response) => {
		const transaction = transactions.writeTransaction;
		vi.spyOn(transactions, "writeTransaction").mockImplementationOnce(async (db, work) => {
			await transaction(db, work);
			throw Object.assign(new Error("Connection lost"), { code: "ECONNRESET" });
		});
		return response;
	});
	expect(await send()).toMatchObject({ created: 3, failed: 0 });
	expect(await run()).toMatchObject({ pending: 0 });
	expect(await links()).toHaveLength(3);
	expect(creates()).toHaveLength(1);
	expect(warning).not.toHaveBeenCalled();
});

// Fail after the real inserts and settings write, before the transaction can commit.
function interruptLinks(times: number, created = 3) {
	const { ctx } = google();
	const write = settings.writeSetting;
	let attempts = 0;
	vi.spyOn(settings, "writeSetting").mockImplementation(async (db, at, key, value) => {
		await write(db, at, key, value);
		if (
			db !== ctx.db &&
			key === "googleRun" &&
			"last" in value &&
			value.last?.created === created
		) {
			if (++attempts <= times) throw new AppError("busy", "Writer unavailable");
		}
	});
	return () => attempts;
}

it("counts only dispatched creates when a filtered batch cannot commit links", async () => {
	const { ctx, control } = google();
	const archived = await ctx.db.selectFrom("person").select("id").executeTakeFirstOrThrow();
	onReply("/v1/contactGroups", async (response) => {
		await archivePerson(ctx, archived.id, "owner");
		return response;
	});
	const attempts = interruptLinks(5, 2);
	expect(await send()).toMatchObject({ created: 0, skipped: 1, failed: 2, error: "busy" });
	expect(attempts()).toBe(5);
	expect(await links()).toEqual([]);
	expect(await run()).toMatchObject({ pending: 2, last: { skipped: 1, failed: 2 } });
	expect(control.google.contacts.size).toBe(2);
});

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

// Run at the point where a crash would leave the interrupted-create marker behind.
function afterStaging(work: (db: Queryable) => Promise<void>) {
	const write = settings.writeSetting;
	const spy = vi.spyOn(settings, "writeSetting").mockImplementation(async (db, at, key, value) => {
		await write(db, at, key, value);
		if (key === "googleRun" && "pending" in value && value.pending === 3) {
			spy.mockRestore();
			await work(db);
		}
	});
}

async function finalAttempt() {
	const { ctx } = google();
	const { id } = await queueSend(ctx);
	await ctx.db.updateTable("job").set({ max_attempts: 1 }).where("id", "=", id).execute();
	await googleWorker(ctx).idle();
	return getJob(ctx.db, id);
}

it.each(["initial request", "retry after 429"])(
	"clears pending on lease loss before dispatch (%s)",
	async (when) => {
		const { ctx, control } = google();
		async function loseLease(db: Queryable) {
			await db.deleteFrom("auth_secret").where("key", "=", "google_busy").execute();
		}
		if (when === "initial request") afterStaging(loseLease);
		else {
			control.enqueue({}, {}, { status: 429, retryAfterSeconds: 0 });
			onCreate(async (response) => {
				await loseLease(ctx.db);
				return response;
			});
		}
		expect(await finalAttempt()).toMatchObject({ status: "failed", lastError: googleBusyMessage });
		expect(creates()).toHaveLength(when === "initial request" ? 0 : 1);
		expect(control.google.contacts.size).toBe(0);
		expect(await run()).toMatchObject({
			pending: 0,
			last: {
				created: 0,
				failed: 3,
				error: "busy",
				reason: "google_busy",
				message: googleBusyMessage,
			},
		});
		expect(await send()).toMatchObject({ created: 3, failed: 0 });
	},
);

it("clears an undispatched create in the job record if the outcome write fails", async () => {
	afterStaging(async (db) => {
		await db.deleteFrom("auth_secret").where("key", "=", "google_busy").execute();
		vi.spyOn(transactions, "writeTransaction").mockRejectedValueOnce(
			new AppError("internal", "Write failed"),
		);
	});
	expect(await finalAttempt()).toMatchObject({ status: "failed", lastError: googleBusyMessage });
	expect(creates()).toHaveLength(0);
	expect(await run()).toMatchObject({
		pending: 0,
		last: { failed: 3, error: "busy", reason: "google_busy" },
	});
});

it.each(["staging", "lease renewal"])("resumes a shutdown before fetch during %s", async (when) => {
	const { ctx, control } = google();
	const worker = googleWorker(ctx);
	let stopping: Promise<void> | undefined;
	afterStaging(async () => {
		if (when === "staging") {
			stopping = worker.stop();
			return;
		}
		const lease = currentGoogleLease();
		if (!lease) throw new Error("Expected a Google lease");
		const renew = lease.beforeMutation;
		vi.spyOn(lease, "beforeMutation").mockImplementationOnce(async () => {
			await renew();
			stopping = worker.stop();
		});
	});
	const { id } = await queueSend(ctx);
	worker.start();
	await waitFor(() => !!stopping);
	await stopping;
	expect(creates()).toHaveLength(0);
	expect(control.google.contacts.size).toBe(0);
	expect(await run()).toMatchObject({ pending: 0, last: { failed: 3, error: "conflict" } });
	await googleWorker(ctx).idle();
	expect(await getJob(ctx.db, id)).toMatchObject({ status: "done", result: { created: 3 } });
	expect(creates()).toHaveLength(1);
});

it("lets a create already sent finish during shutdown and links its contacts", async () => {
	const { ctx } = google();
	const worker = googleWorker(ctx);
	let stopping: Promise<void> | undefined;
	onCreate(async (response) => {
		stopping = worker.stop();
		return response;
	});
	await queueSend(ctx);
	worker.start();
	await waitFor(() => !!stopping);
	await stopping;
	expect(creates()).toHaveLength(1);
	expect(await links()).toHaveLength(3);
	expect(await run()).toMatchObject({ pending: 0 });
	await googleWorker(ctx).idle();
	expect(creates()).toHaveLength(1);
});

it("creates nothing when Start over runs before a create batch is staged", async () => {
	const { ctx, control } = google();
	await send();
	await savePerson(
		ctx,
		null,
		{ edit: person({ latin: "Kim Chen" }), baseUpdatedAt: null },
		"owner",
	);
	const { id } = await queueSend(ctx);
	const read = settings.readSetting;
	const warning = vi.spyOn(ctx.log, "warn");
	const spy = vi.spyOn(settings, "readSetting").mockImplementation(async (db, key) => {
		const state = await read(db, key);
		if (key === "preferences") {
			spy.mockRestore();
			await startOverGoogle(ctx, await changeAccount());
		}
		return state;
	});
	await googleWorker(ctx).idle();
	expect(await getJob(ctx.db, id)).toMatchObject({ status: "done", result: { cancelled: true } });
	expect(warning).toHaveBeenCalledWith(expect.stringContaining("Google account changed"));
	// Start over removed every link, but the batch stops before asking Google to create them again.
	expect(creates()).toHaveLength(1);
	expect(control.google.contacts.size).toBe(3);
	expect(await links()).toHaveLength(0);
	expect(await run()).toEqual(resetState);
});

it("keeps an immediate fetch rejection pending even without a reply", async () => {
	const { ctx } = google();
	const fetch = globalThis.fetch;
	let called = false;
	vi.spyOn(globalThis, "fetch").mockImplementation((url, init) => {
		if (String(url).endsWith(createPath)) {
			called = true;
			throw new TypeError("Connection failed");
		}
		return fetch(url, init);
	});
	expect(await send()).toMatchObject({ failed: 3 });
	expect(called).toBe(true);
	expect(await run()).toMatchObject({ pending: 3 });
	await expect(queueSend(ctx)).rejects.toMatchObject({ code: "conflict" });
});

it.each([200, 400])(
	"rolls back the first write and clears pending with the HTTP %i outcome",
	async (status) => {
		const { control } = google();
		if (status === 400) control.enqueue({}, {}, { status });
		async function snapshot() {
			return { state: await run(), links: (await links()).length };
		}
		type Snapshot = Awaited<ReturnType<typeof snapshot>>;
		let rolledBack: Snapshot | undefined;
		let committed: Snapshot | undefined;
		onCreate(async (response) => {
			const transaction = transactions.writeTransaction;
			const write = vi.spyOn(transactions, "writeTransaction");
			write.mockImplementationOnce(async (db, work) => {
				let inserted = false;
				try {
					return await transaction(db, (tx) =>
						work(
							tx.withPlugin({
								transformQuery({ node }) {
									inserted = InsertQueryNode.is(node);
									return node;
								},
								async transformResult({ result }) {
									if (inserted) throw new AppError("busy", "Writer unavailable");
									return result;
								},
							}),
						),
					);
				} finally {
					rolledBack = await snapshot();
				}
			});
			write.mockImplementationOnce(async (db, work) => {
				const value = await transaction(db, work);
				committed = await snapshot();
				return value;
			});
			return response;
		});
		const created = status === 200 ? 3 : 0;
		const outcome = { created, failed: 3 - created, httpStatus: status === 400 ? status : null };
		expect(await send()).toMatchObject(outcome);
		expect(rolledBack).toMatchObject({
			state: { pending: 3, last: { created: 0, failed: 0, httpStatus: null } },
			links: 0,
		});
		expect(committed).toMatchObject({ state: { pending: 0, last: outcome }, links: created });
		expect(creates()).toHaveLength(1);
	},
);

it("keeps a committed refusal in the job failure record if the final write fails", async () => {
	const { control } = google();
	control.enqueue({}, {}, { status: 400 });
	onCreate(async (response) => {
		const transaction = transactions.writeTransaction;
		vi.spyOn(transactions, "writeTransaction")
			.mockImplementationOnce(transaction)
			.mockRejectedValueOnce(new AppError("busy", "Writer unavailable"));
		return response;
	});
	expect(await finalAttempt()).toMatchObject({ status: "failed" });
	expect(await run()).toMatchObject({
		pending: 0,
		last: { failed: 3, httpStatus: 400, error: "upstream_failed" },
	});
});

// The first five transactions record Google's response. The sixth is runSend's
// final write. If that fails too, only the job failure record can save the outcome.
it.each([5, 6])("preserves HTTP 400 after %i failed outcome writes", async (failures) => {
	const { control } = google();
	control.enqueue({}, {}, { status: 400 });
	let attempts = 0;
	onCreate(async (response) => {
		const write = settings.writeSetting;
		vi.spyOn(settings, "writeSetting").mockImplementation(async (db, at, key, value) => {
			await write(db, at, key, value);
			if (key === "googleRun" && ++attempts <= failures)
				throw new AppError("busy", "Writer unavailable");
		});
		return response;
	});
	const job = await finalAttempt();
	const last = { failed: 3, created: 0, httpStatus: 400, error: "upstream_failed" };
	expect(attempts).toBe(failures + 1);
	if (failures === 5) expect(job).toMatchObject({ status: "done", result: last });
	else expect(job.status).toBe("failed");
	expect(await run()).toMatchObject({ pending: 0, last });
	expect(creates()).toHaveLength(1);
	expect(control.google.contacts.size).toBe(0);
});

it("counts only successful and unknown entries when all link attempts roll back", async () => {
	const { ctx, control } = google();
	onCreate(async (response) => {
		const [first, second] = batch.parse(await response.json()).createdPeople;
		control.google.deleteContact(second.person.resourceName);
		return Response.json({ createdPeople: [first, { status: { code: 3 } }, {}] });
	});
	const attempts = interruptLinks(5, 1);
	expect(await send()).toMatchObject({ created: 0, failed: 3, error: "upstream_failed" });
	expect(attempts()).toBe(5);
	expect(await links()).toHaveLength(0);
	expect(control.google.contacts.size).toBe(2);
	expect(await run()).toMatchObject({ pending: 2 });
	expect(creates()).toHaveLength(1);
	await expect(queueSend(ctx)).rejects.toMatchObject({ code: "conflict" });
});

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
			generation: 0,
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
		expect(await run()).toEqual({ generation: 1, linkEmail: null, last: null, pending: 0 });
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
