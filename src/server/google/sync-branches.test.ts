import { createWriteStream } from "node:fs";
import { join } from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { googleFixture } from "../../../test/helpers/google.ts";
import { contact, identity, person } from "../../../test/helpers/people.ts";
import { held } from "../../../tools/mock-upstream/testkit.ts";
import type { GoogleImportApply } from "../../shared/api.ts";
import { googleBusyMessage } from "../../shared/google.ts";
import { restoreBackup, writeBackup } from "../backup/index.ts";
import { schemaVersion } from "../db/connect.ts";
import { archivePerson, deletePerson } from "../domain/lifecycle.ts";
import { mergePeople, undoMergePeople } from "../domain/merge.ts";
import { getOrganization, saveOrganization } from "../domain/organizations.ts";
import { savePerson } from "../domain/people.ts";
import { snapshotPersonEdit } from "../domain/people-read.ts";
import { getReviewRow, reviewPayload } from "../domain/review.ts";
import { readSetting, writeSetting } from "../domain/settings.ts";
import { bulkTag } from "../domain/tags.ts";
import { getJob } from "../jobs/queue.ts";
import { googleImportJob, readGooglePreview } from "./import.ts";
import {
	cancelSend,
	googleStatus,
	googleWorker,
	queueGoogleImport,
	queueReceive,
	queueSend,
} from "./jobs.ts";
import { readLinkedCopies } from "./links.ts";
import { readBaseline } from "./mapping.ts";
import { peopleApi } from "./people.ts";
import { answerGoogle, sendAgainGoogle } from "./sync.ts";

const fixture = googleFixture({ restoreMocks: true });
const david = { local: "王大明", latin: "David Wang" };
const ching = { local: "林美晴", latin: "Meiching Lin" };
const calls = (path: string) => fixture().control.requests.filter((r) => r.path === path);
const updates = () => calls("/v1/people:batchUpdateContacts");

const busy = { code: "busy", message: googleBusyMessage, details: { reason: "google_busy" } };
const readRequests = ["POST /token", "GET /v1/contactGroups", "GET /v1/people:batchGet"];
const writeRequests = [...readRequests, "POST /v1/people:batchUpdateContacts"];
function requestsSince(start: number) {
	return fixture()
		.control.requests.slice(start)
		.map((r) => `${r.method} ${r.path}`);
}

async function queueFinalSendAttempt() {
	const { ctx } = fixture();
	const { id } = await queueSend(ctx);
	await ctx.db.updateTable("job").set({ max_attempts: 1 }).where("id", "=", id).execute();
	return id;
}

beforeEach(async () => {
	await fixture().connect();
});

async function add(edit = person(david)) {
	return (await savePerson(fixture().ctx, null, { edit, baseUpdatedAt: null }, "owner")).id;
}

async function send(workerContext = fixture().ctx) {
	const { ctx } = fixture();
	const { id } = await queueSend(ctx);
	await googleWorker(workerContext).idle();
	const job = await getJob(ctx.db, id);
	expect(job.status, job.lastError).toBe("done");
	const { last } = await googleStatus(ctx);
	expect(last?.jobId).toBe(id);
	return last;
}

async function receive() {
	const { ctx } = fixture();
	const { id } = await queueReceive(ctx);
	await googleWorker(ctx).idle();
	const { lastReceive } = await googleStatus(ctx);
	expect(lastReceive).toMatchObject({ jobId: id, error: null });
	return lastReceive;
}

function link(personId: string) {
	return fixture()
		.ctx.db.selectFrom("google_link")
		.selectAll()
		.where("person_id", "=", personId)
		.executeTakeFirstOrThrow();
}

async function setup(edit = person(david)) {
	const personId = await add(edit);
	expect(await send()).toMatchObject({ created: 1 });
	const original = await link(personId);
	return { ...fixture(), personId, original, resourceName: original.resource_name };
}

async function question<K extends "google_deleted" | "google_conflict" | "google_update">(kind: K) {
	const row = await fixture()
		.ctx.db.selectFrom("review_item")
		.selectAll()
		.where("kind", "=", kind)
		.where("status", "=", "open")
		.executeTakeFirstOrThrow();
	return { row, payload: reviewPayload(row, kind) };
}

async function missing() {
	const data = await setup();
	data.control.google.deleteContact(data.resourceName);
	expect(await send()).toMatchObject({ conflicts: 1 });
	const { row, payload } = await question("google_deleted");
	return {
		...data,
		row,
		answer: { action: "google_deleted", decision: "stop", ...payload } as const,
	};
}

async function conflict() {
	const data = await setup();
	await data.ctx.db.updateTable("person").set({ note: "台北" }).execute();
	data.control.google.edit(data.resourceName, { biographies: [{ value: "台中" }] });
	expect(await send()).toMatchObject({ conflicts: 1 });
	const {
		row,
		payload: { etag, hash },
	} = await question("google_conflict");
	return {
		...data,
		row,
		answer: { action: "google_conflict", decision: "send_mine", etag, hash } as const,
	};
}

// Interleave one owner action after a standalone read has released its connection.
// The caller still sees the original snapshot, on both SQLite and Postgres.
function afterRead(
	matches: (rows: Record<string, unknown>[]) => boolean,
	action: () => Promise<unknown>,
) {
	const { ctx } = fixture();
	let done = false;
	const db = ctx.db.withPlugin({
		transformQuery: ({ node }) => node,
		async transformResult({ result }) {
			if (!done && matches(result.rows)) {
				done = true;
				await action();
			}
			return result;
		},
	});
	return { ...ctx, db };
}

it("reuses the send's deletion question on a full receive", async () => {
	const { row, advance, original, personId } = await missing();
	advance(60_000);
	expect(await receive()).toMatchObject({ deleted: 1 });
	expect((await question("google_deleted")).row).toEqual(row);
	expect(await link(personId)).toEqual(original);
});

it("drops the shared contact from the deletion question when Google deletes the survivor", async () => {
	const { ctx, control, resourceName } = await setup();
	const keeper = await add(person(ching));
	expect(await send()).toMatchObject({ created: 1 });
	const survivor = (await link(keeper)).resource_name;
	control.google.fold(resourceName, survivor);
	expect(await receive()).toMatchObject({ changed: 1 });
	const { row, payload } = await question("google_deleted");
	expect(payload.mergedWith).toEqual({ personId: keeper, resourceName: survivor });

	control.google.deleteContact(survivor);
	expect(await receive()).toMatchObject({ deleted: 2 });
	const refreshed = await getReviewRow(ctx.db, row.id);
	expect(refreshed.status).toBe("open");
	expect(reviewPayload(refreshed, "google_deleted")).toEqual({ resourceName });
});

it("selects nobody when the saved tag list is empty", async () => {
	const { ctx, control } = fixture();
	await add();
	await writeSetting(ctx.db, ctx.now().toISOString(), "googleOptions", {
		tagIds: [],
		daily: false,
	});
	const count = control.requests.length;
	expect(await send()).toMatchObject({ created: 0, skipped: 0, failed: 0 });
	expect(control.requests).toHaveLength(count);
	expect(await ctx.db.selectFrom("google_link").selectAll().execute()).toEqual([]);
});

it("omits a person archived between selection and loading the batch", async () => {
	const { ctx, control } = fixture();
	const id = await add();
	const worker = afterRead(
		([row]) => row?.id === id && Object.keys(row).length === 1,
		() => archivePerson(ctx, id, "owner"),
	);
	expect(await send(worker)).toMatchObject({ created: 0, failed: 0 });
	expect(control.google.contacts.size).toBe(0);
	expect(calls("/v1/people:batchCreateContacts")).toHaveLength(0);
});

it.each(["create", "update"])(
	"honors cancellation during label lookup before a batch %s",
	async (kind) => {
		const { ctx, control } = fixture();
		const id = await add();
		if (kind === "update") {
			expect(await send()).toMatchObject({ created: 1 });
			await ctx.db.updateTable("person").set({ note: "新竹" }).execute();
		}
		const previous = await ctx.db
			.selectFrom("google_link")
			.selectAll()
			.where("person_id", "=", id)
			.execute();
		const start = control.requests.length;
		const worker = afterRead(
			() =>
				control.requests.length > start && control.requests.at(-1)?.path === "/v1/contactGroups",
			() => cancelSend(ctx),
		);
		expect(await send(worker)).toMatchObject({
			cancelled: true,
			created: 0,
			updated: 0,
			failed: 0,
		});
		expect(control.requests.slice(start).map((r) => r.path)).toEqual([
			"/token",
			"/v1/contactGroups",
		]);
		expect(await ctx.db.selectFrom("google_link").selectAll().execute()).toEqual(previous);
		expect((await googleStatus(ctx)).pending).toBe(0);
	},
);

it("blocks an already queued send when an interrupted create becomes pending", async () => {
	const { ctx, control } = fixture();
	await add();
	const job = await queueSend(ctx);
	const run = await readSetting(ctx.db, "googleRun");
	await writeSetting(ctx.db, ctx.now().toISOString(), "googleRun", {
		...run,
		linkEmail: control.google.email,
		pending: 1,
	});
	const count = control.requests.length;
	await googleWorker(ctx).idle();
	expect(await getJob(ctx.db, job.id)).toMatchObject({ status: "failed", attempts: 1 });
	expect(await googleStatus(ctx)).toMatchObject({
		pending: 1,
		last: { jobId: job.id, error: "conflict" },
	});
	expect(control.requests).toHaveLength(count);
});

it("skips a deferred conflict for one send when a rename removes the disagreement", async () => {
	const { ctx, row, answer, control, resourceName, personId } = await conflict();
	await answerGoogle(ctx, row, { ...answer, decision: "later" });
	const renamed = control.google.rename(resourceName);
	control.google.edit(renamed, { biographies: [] });
	expect(await send()).toMatchObject({ skipped: 1, conflicts: 0, updated: 0 });
	expect(updates()).toHaveLength(0);
	expect((await link(personId)).resource_name).toBe(renamed);
	expect(await getReviewRow(ctx.db, row.id)).toMatchObject({
		status: "dismissed",
		resolution_json: JSON.stringify({ reason: "renamed" }),
	});
	expect(await send()).toMatchObject({ updated: 1 });
	expect(control.google.contacts.get(renamed)?.biographies).toMatchObject([{ value: "台北" }]);
});

async function restoreSharedLink() {
	const { ctx, personId, resourceName, control } = await setup();
	const keeper = await add(person(ching));
	await mergePeople(ctx, keeper, personId, "owner");
	control.google.deleteContact(resourceName);
	expect(await send()).toMatchObject({ conflicts: 1 });
	const { row, payload } = await question("google_deleted");
	await answerGoogle(ctx, row, { action: "google_deleted", decision: "recreate", ...payload });
	expect(await send()).toMatchObject({ created: 1 });
	// The replacement has taken the old name, so undo restores a shared reference.
	control.google.rename((await link(keeper)).resource_name, resourceName);
	await send();
	await undoMergePeople(ctx, personId, "owner");
	const shared = await question("google_deleted");
	expect(shared.payload.mergedWith).toEqual({ personId: keeper, resourceName });
	// A shared reference is checked against the local owner after the Google read.
	const afterLookup = (action: () => Promise<unknown>) => {
		// A deletion answer also reads the other person's name before calling Google.
		const before = calls("/v1/people:batchGet").length;
		return afterRead(
			([row]) =>
				row?.resource_name === resourceName &&
				Object.keys(row).length === 1 &&
				calls("/v1/people:batchGet").length > before,
			action,
		);
	};
	const stop = { action: "google_deleted", decision: "stop", ...shared.payload } as const;
	return { ...fixture(), personId, keeper, resourceName, shared, stop, afterLookup };
}

it("does not follow a shared alias to a different Google contact after a fold", async () => {
	const { ctx, personId, resourceName, control } = await restoreSharedLink();
	const alias = (await link(personId)).resource_name;
	const target = "people/other";
	control.google.edit(target, { names: [{ givenName: "Other" }] });
	control.google.fold(resourceName, target);
	const start = control.requests.length;
	const copies = await readLinkedCopies(ctx.db, peopleApi(ctx), new Set([alias, resourceName]));
	expect(control.requests.slice(start).map((r) => `${r.method} ${r.path}`)).toEqual([
		"POST /token",
		"GET /v1/people:batchGet",
	]);
	expect(copies.get(resourceName)?.resourceName).toBe(target);
	expect(copies.has(alias)).toBe(false);
});

async function withoutSharedOwner() {
	const data = await restoreSharedLink();
	const { ctx, keeper, personId } = data;
	await deletePerson(ctx, keeper, { deleteCards: false }, "owner");
	const survivor = await link(personId);
	const { row, payload } = await question("google_deleted");
	expect(payload).toEqual({ resourceName: survivor.resource_name });
	return { ...data, survivor, row, payload };
}

async function importJob(input: GoogleImportApply | null = null) {
	const { ctx } = fixture();
	const { id } = await queueGoogleImport(ctx, input);
	await googleWorker(ctx).idle();
	const job = await googleImportJob(ctx.db, id);
	expect(job.status).toBe("done");
	return job;
}

it("excludes a pending shared alias from import and full receive after deleting the owner", async () => {
	const { ctx, row, personId, survivor } = await withoutSharedOwner();
	expect.soft((await importJob()).count).toBe(0);
	expect.soft((await googleStatus(ctx)).unlinkedRead?.unlinked).toBe(0);
	expect.soft(await receive()).toMatchObject({ unlinked: 0, deleted: 1 });
	expect(await link(personId)).toEqual(survivor);
	expect((await question("google_deleted")).row).toEqual(row);
});

async function foldedContact() {
	const data = await setup();
	const { control, resourceName } = data;
	const keeper = await add(person(ching));
	expect(await send()).toMatchObject({ created: 1 });
	const target = (await link(keeper)).resource_name;
	control.google.fold(resourceName, target);
	expect(await receive()).toMatchObject({ changed: 1, unlinked: 0 });
	const { payload } = await question("google_deleted");
	expect(payload.mergedWith).toEqual({ personId: keeper, resourceName: target });
	return { ...data, keeper, target };
}

async function stopSharing() {
	const { row, payload } = await question("google_deleted");
	await answerGoogle(fixture().ctx, row, {
		action: "google_deleted",
		decision: "stop",
		...payload,
	});
}

async function fullReceive() {
	const { ctx } = fixture();
	const run = await readSetting(ctx.db, "googleRun");
	await writeSetting(ctx.db, ctx.now().toISOString(), "googleRun", {
		...run,
		syncToken: undefined,
	});
	return receive();
}

it("excludes a folded contact while its exact owner is still linked", async () => {
	const { ctx } = await foldedContact();
	expect((await importJob()).count).toBe(0);
	expect((await googleStatus(ctx)).lastReceive?.unlinked).toBe(0);
	expect(await fullReceive()).toMatchObject({ unlinked: 0 });
});

it.each(["pending", "stop before deletion", "stop after deletion"])(
	"reserves the surviving Google name after a fold and owner deletion (%s)",
	async (state) => {
		const { ctx, keeper, personId, resourceName, target, control } = await foldedContact();
		if (state === "stop before deletion") await stopSharing();
		await deletePerson(ctx, keeper, { deleteCards: false }, "owner");
		const alias = (await link(personId)).resource_name;
		expect(alias).toMatch(/^shared:[0-9a-f-]{36}:/);
		expect(alias.endsWith(`:${resourceName}`)).toBe(true);
		if (state === "stop after deletion") await stopSharing();
		const pending = state === "pending";
		expect((await link(personId)).deleted_in_google).toBe(pending ? 0 : 1);
		if (pending)
			expect((await question("google_deleted")).payload).toEqual({ resourceName: alias });
		// The old name no longer redirects. Only the saved survivor can identify the contact.
		control.google.edit(resourceName, { names: [{ givenName: "Unrelated" }] });
		control.google.deleteContact(resourceName);
		const original = control.google.contacts.get(target);
		const start = control.requests.length;
		expect(await fullReceive()).toMatchObject({ unlinked: 0, changed: 0 });
		expect(requestsSince(start)).toEqual(
			pending ? fullReadRequests : fullReadRequests.filter((r) => !r.endsWith("batchGet")),
		);
		const preview = control.requests.length;
		expect((await importJob()).count).toBe(0);
		expect(requestsSince(preview)).toEqual(fullReadRequests);
		expect((await googleStatus(ctx)).lastReceive?.unlinked).toBe(0);
		const sending = control.requests.length;
		expect(await send()).toMatchObject({ created: 0, updated: 0 });
		expect(requestsSince(sending)).toEqual(pending ? readRequests : []);
		expect(control.google.contacts.get(target)).toEqual(original);
		if (pending) {
			const { row, payload } = await question("google_deleted");
			await answerGoogle(ctx, row, { action: "google_deleted", decision: "recreate", ...payload });
		} else await deletePerson(ctx, personId, { deleteCards: false }, "owner");
		expect((await importJob()).count).toBe(1);
	},
);

const fullReadRequests = [
	"POST /token",
	"GET /v1/people/me/connections",
	"GET /v1/people:batchGet",
	"GET /v1/contactGroups",
];

it.each(["before deletion", "after deletion", "after Stop"])(
	"follows shared contact renames %s without retargeting the alias",
	async (timing) => {
		const { ctx, control, keeper, personId, resourceName } = await restoreSharedLink();
		const alias = (await link(personId)).resource_name;
		if (timing !== "before deletion")
			await deletePerson(ctx, keeper, { deleteCards: false }, "owner");
		if (timing === "after Stop") await stopSharing();
		const renamed = control.google.rename(resourceName);
		const start = control.requests.length;
		expect(await receive()).toMatchObject({ unlinked: 0 });
		expect(requestsSince(start)).toEqual(fullReadRequests);
		if (timing === "before deletion") {
			expect((await link(keeper)).resource_name).toBe(renamed);
			await deletePerson(ctx, keeper, { deleteCards: false }, "owner");
		}
		expect((await link(personId)).resource_name).toBe(alias);
		expect(readBaseline((await link(personId)).baseline_json).sharedReservation).toBe(renamed);
		const next = control.google.rename(renamed);
		const preview = control.requests.length;
		expect((await importJob()).count).toBe(0);
		expect(requestsSince(preview)).toEqual(fullReadRequests);
		expect((await googleStatus(ctx)).lastReceive?.unlinked).toBe(0);
		expect(readBaseline((await link(personId)).baseline_json).sharedReservation).toBe(next);
		const latest = control.google.rename(next);
		await receive();
		expect(readBaseline((await link(personId)).baseline_json).sharedReservation).toBe(latest);
		const sending = control.requests.length;
		expect(await send()).toMatchObject({ updated: 0, created: 0 });
		expect(requestsSince(sending)).toEqual(timing === "after Stop" ? [] : readRequests);
		expect((await link(personId)).resource_name).toBe(alias);
		if (timing !== "after Stop")
			expect((await question("google_deleted")).row.person_id).toBe(personId);
	},
);

it("restores a stopped reservation and follows its next rename after the original redirect expires", async () => {
	const { ctx, runtime, control, resourceName, personId } = await withoutSharedOwner();
	await stopSharing();
	const renamed = control.google.rename(resourceName);
	await fullReceive();
	const path = join(runtime.dataDir, "stopped.zip");
	const options = {
		schemaVersion: schemaVersion(ctx.dialect),
		appVersion: "0.1.0",
		createdAt: ctx.now(),
	};
	await writeBackup(ctx, createWriteStream(path), options);
	await deletePerson(ctx, personId, { deleteCards: false }, "owner");
	await restoreBackup(ctx, path, options);
	control.google.edit(resourceName, { names: [{ givenName: "Unrelated" }] });
	const latest = control.google.rename(renamed);
	expect((await importJob()).count).toBe(1);
	expect(await ctx.db.selectFrom("google_import").select("resource_name").execute()).toEqual([
		{ resource_name: resourceName },
	]);
	expect(readBaseline((await link(personId)).baseline_json).sharedReservation).toBe(latest);
	expect(await fullReceive()).toMatchObject({ unlinked: 1 });
});

it("recovers a redirect for an older alias with no stored reservation", async () => {
	const { ctx, control, personId, resourceName } = await withoutSharedOwner();
	const baseline = readBaseline((await link(personId)).baseline_json);
	delete baseline.sharedReservation;
	await ctx.db
		.updateTable("google_link")
		.set({ baseline_json: JSON.stringify(baseline) })
		.where("person_id", "=", personId)
		.execute();
	const current = control.google.rename(resourceName);
	expect((await importJob()).count).toBe(0);
	expect(readBaseline((await link(personId)).baseline_json).sharedReservation).toBe(current);
});

it("retains a rename observed by the owner's send when the old redirect expires", async () => {
	const { ctx, control, personId, keeper, resourceName } = await restoreSharedLink();
	const alias = (await link(personId)).resource_name;
	const current = control.google.rename(resourceName);
	await send();
	expect((await link(keeper)).resource_name).toBe(current);
	expect((await link(personId)).resource_name).toBe(alias);
	await deletePerson(ctx, keeper, { deleteCards: false }, "owner");
	control.google.edit(resourceName, { names: [{ givenName: "Unrelated" }] });
	expect((await importJob()).count).toBe(1);
	expect(await ctx.db.selectFrom("google_import").select("resource_name").execute()).toEqual([
		{ resource_name: resourceName },
	]);
});

it("reserves a renamed contact when preview is the first read after deletion", async () => {
	const { ctx, control, resourceName, personId } = await withoutSharedOwner();
	const current = control.google.rename(resourceName);
	expect((await importJob()).count).toBe(0);
	expect((await googleStatus(ctx)).unlinkedRead?.unlinked).toBe(0);
	expect(await receive()).toMatchObject({ unlinked: 0 });
	expect((await question("google_deleted")).row.person_id).toBe(personId);
	await deletePerson(ctx, personId, { deleteCards: false }, "owner");
	expect((await importJob()).count).toBe(1);
	expect(await ctx.db.selectFrom("google_import").select("resource_name").execute()).toEqual([
		{ resource_name: current },
	]);
});

for (const scenario of ["unchanged", "fold", "rename", "stopped fold", "stopped rename"]) {
	it.each(["new", "merge"] as const)(
		`refuses a stale %s import claimed by a shared alias (${scenario})`,
		async (action) => {
			const data = scenario.endsWith("fold") ? await foldedContact() : await restoreSharedLink();
			const { ctx, control, keeper, personId } = data;
			await deletePerson(ctx, keeper, { deleteCards: false }, "owner");
			if (scenario.startsWith("stopped")) await stopSharing();
			const survivor = await link(personId);
			const review = survivor.deleted_in_google ? null : (await question("google_deleted")).row;
			const resourceName =
				"target" in data
					? data.target
					: scenario.endsWith("rename")
						? control.google.rename(data.resourceName)
						: data.resourceName;
			const target = await add(person({ latin: "Ember Moss" }));
			control.google.edit(resourceName, { names: [{ givenName: "Ember", familyName: "Moss" }] });
			// Reproduce a preview saved before the alias claimed this resource.
			await ctx.db.deleteFrom("google_link").where("person_id", "=", personId).execute();
			expect((await importJob()).count).toBe(1);
			const { previewId, contacts } = await readGooglePreview(ctx.db);
			expect(contacts[0]?.candidates).toContainEqual(expect.objectContaining({ personId: target }));
			await ctx.db.insertInto("google_link").values(survivor).execute();
			const decision =
				action === "new" ? { position: 1, action } : { position: 1, action, personId: target };
			const start = control.requests.length;
			const { report } = await importJob({ previewId, decisions: [decision] });
			expect(requestsSince(start)).toEqual([...readRequests, "GET /v1/people:batchGet"]);
			expect(report).toEqual({
				created: [],
				merged: [],
				failed: [],
				skipped: [1],
				notices: [{ position: 1, reason: "resource_linked" }],
			});
			expect(
				await ctx.db.selectFrom("google_link").select(["person_id", "resource_name"]).execute(),
			).toEqual([{ person_id: personId, resource_name: survivor.resource_name }]);
			expect(readBaseline((await link(personId)).baseline_json).sharedReservation).toBe(
				resourceName,
			);
			if (review) expect((await question("google_deleted")).row).toEqual(review);
			if (scenario === "unchanged") expect(await link(personId)).toEqual(survivor);
		},
	);
}

it.each(["stop", "recreate"] as const)(
	"reserves the original Google contact until the alias is released after %s",
	async (decision) => {
		const { ctx, control, personId, resourceName, survivor, row, payload } =
			await withoutSharedOwner();
		const original = control.google.contacts.get(resourceName);
		const start = control.requests.length;
		await answerGoogle(ctx, row, { action: "google_deleted", decision, ...payload });
		expect(control.requests.slice(start).map((r) => r.path)).toEqual([
			"/token",
			"/v1/people:batchGet",
		]);
		expect((await getReviewRow(ctx.db, row.id)).status).toBe("resolved");
		if (decision === "stop") {
			expect(await link(personId)).toMatchObject({
				resource_name: survivor.resource_name,
				deleted_in_google: 1,
			});
			const stopped = control.requests.length;
			expect(await send()).toMatchObject({ skipped: 1, created: 0, updated: 0 });
			expect(control.requests.slice(stopped)).toEqual([]);
			expect.soft((await importJob()).count).toBe(0);
			expect.soft(await receive()).toMatchObject({ unlinked: 0 });
			const resume = control.requests.length;
			expect(
				await sendAgainGoogle(ctx, { personId, resourceName: survivor.resource_name }),
			).toEqual({ personId, outcome: "create" });
			expect(control.requests.slice(resume).map((r) => r.path)).toEqual([
				"/token",
				"/v1/people:batchGet",
			]);
		}
		expect(await ctx.db.selectFrom("google_link").selectAll().execute()).toEqual([]);
		const sending = control.requests.length;
		expect(await send()).toMatchObject({ created: 1, updated: 0 });
		expect(control.requests.slice(sending).map((r) => `${r.method} ${r.path}`)).toEqual([
			"POST /token",
			"GET /v1/contactGroups",
			"POST /v1/people:batchCreateContacts",
		]);
		expect((await link(personId)).resource_name).not.toBe(resourceName);
		expect(control.google.contacts.get(resourceName)).toEqual(original);
		expect((await importJob()).count).toBe(1);
		expect(await ctx.db.selectFrom("google_import").select("resource_name").execute()).toEqual([
			{ resource_name: resourceName },
		]);
		const status = await googleStatus(ctx);
		expect((status.lastReceive ?? status.unlinkedRead)?.unlinked).toBe(1);
		const { previewId } = await readGooglePreview(ctx.db);
		const applied = await importJob({ previewId, decisions: [{ position: 1, action: "new" }] });
		expect(applied.report?.created).toHaveLength(1);
		const after = await googleStatus(ctx);
		expect((after.lastReceive ?? after.unlinkedRead)?.unlinked).toBe(0);
	},
);

async function checkSurvivingLink(
	personId: string,
	original: Awaited<ReturnType<typeof link>>,
	shared: Awaited<ReturnType<typeof restoreSharedLink>>["shared"],
) {
	const { control, ctx } = fixture();
	const start = control.requests.length;
	const requests = vi.spyOn(globalThis, "fetch");
	const before = await getReviewRow(ctx.db, shared.row.id);
	expect(before).toEqual({
		...shared.row,
		payload_json: JSON.stringify({ resourceName: original.resource_name }),
	});
	expect(await receive()).toMatchObject({ deleted: 1, changed: 0, unlinked: 0 });
	expect((await question("google_deleted")).row).toEqual(before);
	expect(await send()).toMatchObject({ created: 0, updated: 0, conflicts: 1 });
	const lookups = requests.mock.calls
		.map(([input]) => new URL(input instanceof Request ? input.url : String(input)))
		.filter((url) => url.pathname === "/v1/people:batchGet");
	expect(lookups).toHaveLength(2);
	for (const url of lookups)
		expect(url.searchParams.getAll("resourceNames")).toEqual([
			shared.payload.mergedWith?.resourceName,
		]);
	expect(control.requests.slice(start).map((r) => `${r.method} ${r.path}`)).toEqual([
		"POST /token",
		"GET /v1/people/me/connections",
		"GET /v1/people:batchGet",
		"GET /v1/contactGroups",
		"POST /token",
		"GET /v1/contactGroups",
		"GET /v1/people:batchGet",
	]);
	expect((await question("google_deleted")).row).toEqual(before);
	expect(await link(personId)).toEqual(original);
}

it("drops the send plan when the shared owner is erased after lease expiry", async () => {
	const { ctx, keeper, personId, resourceName, shared, afterLookup, control } =
		await restoreSharedLink();
	const original = await link(personId);
	const worker = afterLookup(() => {
		fixture().advance(46_000);
		return deletePerson(ctx, keeper, { deleteCards: false }, "owner");
	});
	const before = control.google.contacts.get(resourceName);
	const id = await queueFinalSendAttempt();
	await googleWorker(worker).idle();
	expect(await getJob(ctx.db, id)).toMatchObject({
		status: "failed",
		lastError: googleBusyMessage,
	});
	expect(control.google.contacts.get(resourceName)).toEqual(before);
	expect(await link(personId)).toEqual(original);
	await checkSurvivingLink(personId, original, shared);
	expect(control.google.contacts.get(resourceName)).toEqual(before);
});

it("leaves the deletion question open when the shared contact loses its owner during Stop", async () => {
	const { ctx, keeper, personId, afterLookup, shared, stop, control, resourceName } =
		await restoreSharedLink();
	const before = control.google.contacts.get(resourceName);
	const original = await link(personId);
	const answering = afterLookup(() => {
		fixture().advance(46_000);
		return deletePerson(ctx, keeper, { deleteCards: false }, "owner");
	});
	await expect(answerGoogle(answering, shared.row, stop)).rejects.toMatchObject(busy);
	expect(await link(personId)).toEqual(original);
	await checkSurvivingLink(personId, original, shared);
	expect(control.google.contacts.get(resourceName)).toEqual(before);
});

it("retargets a stale deletion question when the replacement contact disappears", async () => {
	const { ctx, keeper, personId, resourceName, afterLookup, control, advance, shared, stop } =
		await restoreSharedLink();
	await archivePerson(ctx, keeper, "owner");
	control.google.deleteContact(resourceName);
	const answering = afterLookup(async () => {
		// While the old answer is waiting to report the missing shared contact,
		// a new lease holder detects the deletion and the owner stops sending.
		advance(46_000);
		expect(await send()).toMatchObject({ conflicts: 1 });
		const { row, payload } = await question("google_deleted");
		await answerGoogle(ctx, row, { action: "google_deleted", decision: "stop", ...payload });
	});
	await expect(answerGoogle(answering, shared.row, stop)).rejects.toMatchObject(busy);
	// The expired answer cannot reopen the old question.
	await sendAgainGoogle(ctx, { personId, resourceName: stop.resourceName });
	expect(await send()).toMatchObject({ created: 1 });
	const replacement = (await link(personId)).resource_name;
	expect(replacement).not.toBe(stop.resourceName);
	expect((await getReviewRow(ctx.db, shared.row.id)).status).toBe("resolved");

	control.google.deleteContact(replacement);
	expect(await receive()).toMatchObject({ deleted: 1 });
	expect((await question("google_deleted")).payload).toEqual({ resourceName: replacement });
});

it("rolls back a stale Stop when a replacement reuses the deletion question", async () => {
	const { ctx, keeper, personId, resourceName, afterLookup, control, advance } =
		await restoreSharedLink();
	await archivePerson(ctx, keeper, "owner");
	control.google.deleteContact(resourceName);
	expect(await send()).toMatchObject({ conflicts: 1 });
	const { row, payload } = await question("google_deleted");
	expect(payload.mergedWith).toBeUndefined();
	const answer = { action: "google_deleted", decision: "stop", ...payload } as const;
	const answering = afterLookup(async () => {
		// A new lease holder recreates the missing contact while the old answer
		// is waiting to commit. A second deletion reopens the same subject.
		advance(46_000);
		await answerGoogle(ctx, row, { ...answer, decision: "recreate" });
		expect(await send()).toMatchObject({ created: 1 });
		control.google.deleteContact((await link(personId)).resource_name);
		expect(await send()).toMatchObject({ conflicts: 1 });
	});
	await expect(answerGoogle(answering, row, answer)).rejects.toMatchObject(busy);
	const replacement = await link(personId);
	expect(replacement.resource_name).not.toBe(payload.resourceName);
	expect(replacement.deleted_in_google).toBe(0);
	const reopened = await question("google_deleted");
	expect(reopened.row.id).toBe(row.id);
	expect(reopened.payload.resourceName).toBe(replacement.resource_name);
});

it("rejects Send again when a merge transfers the stopped link", async () => {
	const { ctx, personId, row, answer, resourceName, control } = await missing();
	await answerGoogle(ctx, row, answer);
	const keeper = await add(person(ching));
	control.google.edit(resourceName, { biographies: [{ value: "台中" }] });
	const resuming = afterRead(
		([result]) => result?.resource_name === resourceName,
		() => mergePeople(ctx, keeper, personId, "owner"),
	);
	await expect(sendAgainGoogle(resuming, { personId, resourceName })).rejects.toMatchObject({
		code: "conflict",
	});
	expect(await link(keeper)).toMatchObject({ resource_name: resourceName, deleted_in_google: 1 });
	expect(
		await ctx.db
			.selectFrom("change_log")
			.select("id")
			.where("action", "=", "google_send_again")
			.execute(),
	).toEqual([]);
});

it("rejects an old Send again after the renamed contact has been stopped again", async () => {
	const { ctx, control, personId, resourceName, row, answer, advance } = await missing();
	await answerGoogle(ctx, row, answer);
	control.google.edit(resourceName, {});
	const renamed = control.google.rename(resourceName);
	const before = calls("/v1/people:batchGet").length;
	const resuming = afterRead(
		() => calls("/v1/people:batchGet").length > before,
		async () => {
			// A new lease holder follows the rename, then the owner stops the new name.
			advance(46_000);
			await sendAgainGoogle(ctx, { personId, resourceName });
			control.google.deleteContact(renamed);
			expect(await send()).toMatchObject({ conflicts: 1 });
			const current = await question("google_deleted");
			await answerGoogle(ctx, current.row, { ...answer, resourceName: renamed });
			control.google.edit(renamed, {});
		},
	);
	await expect(sendAgainGoogle(resuming, { personId, resourceName })).rejects.toMatchObject(busy);
	expect(await ctx.db.selectFrom("google_link").selectAll().execute()).toMatchObject([
		{ person_id: personId, resource_name: renamed, deleted_in_google: 1 },
	]);
});

it.each(["restored", "missing"])(
	"preserves the archive dismissal when answering a deletion for a %s contact",
	async (state) => {
		const { ctx, row, personId, answer, control, resourceName, original } = await missing();
		if (state === "restored")
			control.google.edit(resourceName, { biographies: [{ value: "台北" }] });
		const answering = afterRead(
			([result]) => result?.resource_name === resourceName,
			() => archivePerson(ctx, personId, "owner"),
		);
		await expect(answerGoogle(answering, row, answer)).rejects.toMatchObject({ code: "conflict" });
		expect(await getReviewRow(ctx.db, row.id)).toMatchObject({
			status: "dismissed",
			resolution_json: JSON.stringify({ reason: "archived" }),
		});
		expect(await link(personId)).toEqual(original);
	},
);

it("rejects a second answer without looking up a resolved deletion", async () => {
	const { ctx, row, answer, control, personId } = await missing();
	await answerGoogle(ctx, row, answer);
	const count = control.requests.length;
	await expect(answerGoogle(ctx, row, { ...answer, decision: "recreate" })).rejects.toMatchObject({
		code: "conflict",
	});
	expect(control.requests).toHaveLength(count);
	expect((await link(personId)).deleted_in_google).toBe(1);
	expect((await getReviewRow(ctx.db, row.id)).resolution_json).toBe(
		JSON.stringify({ decision: "stop" }),
	);
});

it("rejects a deletion answer if a merge takes the link after the question is read", async () => {
	const { ctx, row, personId, answer, original, control } = await missing();
	const keeper = await add(person(ching));
	const count = control.requests.length;
	const answering = afterRead(
		([result]) => result?.id === row.id,
		() => mergePeople(ctx, keeper, personId, "owner"),
	);
	await expect(answerGoogle(answering, row, answer)).rejects.toMatchObject({ code: "conflict" });
	expect(control.requests).toHaveLength(count);
	expect(await link(keeper)).toEqual({ ...original, person_id: keeper });
	expect((await getReviewRow(ctx.db, row.id)).status).toBe("dismissed");
});

it.each(["present", "missing"])(
	"refuses Send mine before label lookup or update for an archived person with a %s Google contact",
	async (state) => {
		const { ctx, control, row, answer, resourceName, personId } = await conflict();
		if (state === "missing") control.google.deleteContact(resourceName);
		const previous = await link(personId);
		const labels = () => calls("/v1/contactGroups").filter((r) => r.method === "GET");
		const before = labels().length;
		const answering = afterRead(
			([result]) => result?.resource_name === resourceName,
			() => archivePerson(ctx, personId, "owner"),
		);
		await expect(answerGoogle(answering, row, answer)).rejects.toMatchObject({ code: "conflict" });
		expect(updates().filter((r) => r.method === "POST")).toHaveLength(0);
		expect(labels()).toHaveLength(before);
		expect(await link(personId)).toEqual(previous);
		expect((await getReviewRow(ctx.db, row.id)).status).toBe("dismissed");
	},
);

it("resolves a superseded conflict without writing when Google now agrees", async () => {
	const { ctx, row, answer, control, resourceName } = await conflict();
	control.google.edit(resourceName, {
		biographies: [{ value: "台北", contentType: "TEXT_PLAIN" }],
	});
	await expect(answerGoogle(ctx, row, answer)).rejects.toMatchObject({ code: "conflict" });
	expect(await getReviewRow(ctx.db, row.id)).toMatchObject({
		status: "resolved",
		resolution_json: JSON.stringify({ reason: "superseded" }),
	});
	expect(updates()).toHaveLength(0);
});

it("refreshes Send mine when creating a missing label changes the proposal", async () => {
	const { ctx, control, personId, resourceName } = await setup();
	await bulkTag(ctx, [personId], { name: "客戶", category: "relationship" }, "add", "owner");
	control.google.edit(resourceName, { phoneNumbers: [{ value: "+886912345678" }] });
	expect(await receive()).toMatchObject({ changed: 1 });
	const {
		row,
		payload: { hash, etag },
	} = await question("google_conflict");
	await expect(
		answerGoogle(ctx, row, { action: "google_conflict", decision: "send_mine", hash, etag }),
	).rejects.toMatchObject({ code: "conflict" });
	expect([...control.google.groups.values()].some((g) => g.name === "客戶")).toBe(true);
	expect(updates()).toHaveLength(0);
	const refreshed = await question("google_conflict");
	expect(refreshed.payload.hash).not.toBe(hash);
	await answerGoogle(ctx, refreshed.row, {
		action: "google_conflict",
		decision: "send_mine",
		hash: refreshed.payload.hash,
		etag: refreshed.payload.etag,
	});
	expect(control.google.contacts.get(resourceName)?.phoneNumbers).toEqual([]);
});

// Only the review's preflight read sees the old copy. The emulator handles
// the write against its current contacts, then answers the verification read.
function preflight(resourceName: string) {
	const { control } = fixture();
	const person = control.google.contacts.get(resourceName);
	control.enqueue({}, { value: { responses: [{ requestedResourceName: resourceName, person }] } });
}

it("replaces Send mine with a deletion question when the contact disappears at write time", async () => {
	const { ctx, row, answer, control, resourceName, personId, original } = await conflict();
	preflight(resourceName);
	control.google.deleteContact(resourceName);
	await answerGoogle(ctx, row, answer);
	expect(updates()).toHaveLength(1);
	expect((await getReviewRow(ctx.db, row.id)).status).toBe("dismissed");
	expect((await question("google_deleted")).payload).toEqual({ resourceName });
	expect(await link(personId)).toEqual(original);
});

it("confirms Keep mine when a concurrent Google edit omits the emptied phone list", async () => {
	const { ctx, control, resourceName, personId } = await setup();
	control.google.edit(resourceName, { phoneNumbers: [{ value: "+886912345678" }] });
	expect(await receive()).toMatchObject({ changed: 1 });
	const {
		row,
		payload: { hash, etag },
	} = await question("google_update");
	preflight(resourceName);
	const latest = control.google.edit(resourceName, { phoneNumbers: undefined });
	await answerGoogle(ctx, row, { action: "google_update", decision: "keep_mine", hash, etag });
	expect(updates()).toHaveLength(1);
	expect((await link(personId)).etag).toBe(latest.person.etag);
	expect(await getReviewRow(ctx.db, row.id)).toMatchObject({
		status: "resolved",
		resolution_json: JSON.stringify({ decision: "keep_mine" }),
	});
});

it("keeps the past job protected through a second incoming organization change", async () => {
	const { ctx, control, resourceName, personId } = await setup(
		person(david, { identities: [identity({ latin: "North" }, [{ latin: "Director" }])] }),
	);
	await ctx.db.updateTable("organization").set({ name_latin: "South" }).execute();
	async function keepTitle(title: string) {
		control.google.edit(resourceName, { organizations: [{ name: "North", title }] });
		expect(await receive()).toMatchObject({ changed: 1 });
		const {
			row,
			payload: { hash, etag },
		} = await question("google_conflict");
		await answerGoogle(ctx, row, {
			action: "google_conflict",
			decision: "keep_google",
			hash,
			etag,
		});
	}
	await keepTitle("VP");
	// An unrelated local edit makes the next incoming question a conflict.
	await ctx.db.updateTable("person").set({ note: "新竹" }).execute();
	await keepTitle("CEO");
	expect(JSON.parse((await link(personId)).baseline_json).organizations).toMatchObject({
		keptPastJob: true,
		google: [{ name: "North", title: "CEO" }],
	});
	await ctx.db.updateTable("identity_title").set({ title_latin: "Chair" }).execute();
	expect(await send()).toMatchObject({ conflicts: 1 });
	expect(updates()).toHaveLength(0);
});

it("keeps a folded Google contact read-only after its local owner is erased", async () => {
	const { ctx, personId, control, resourceName } = await setup();
	const keeper = await add(person(ching));
	await send();
	const target = (await link(keeper)).resource_name;
	control.google.fold(resourceName, target);
	await receive();
	const { row, payload } = await question("google_deleted");
	expect(payload.mergedWith?.personId).toBe(keeper);
	await deletePerson(ctx, keeper, { deleteCards: false }, "owner");
	await ctx.db
		.updateTable("person")
		.set({ note: "Keep local" })
		.where("id", "=", personId)
		.execute();
	const before = control.google.contacts.get(target);
	const count = updates().length;
	await receive();
	expect(await send()).toMatchObject({ conflicts: 1, created: 0, updated: 0 });
	expect(updates()).toHaveLength(count);
	expect(control.google.contacts.get(target)).toEqual(before);
	const surviving = await question("google_deleted");
	expect(surviving.row.id).toBe(row.id);
	expect(surviving.payload).toEqual({ resourceName: (await link(personId)).resource_name });
	await answerGoogle(ctx, surviving.row, {
		action: "google_deleted",
		decision: "stop",
		...surviving.payload,
	});
	expect((await link(personId)).deleted_in_google).toBe(1);
});

async function reviewText() {
	const rows = await fixture()
		.ctx.db.selectFrom("review_item")
		.select(["kind", "status", "person_id", "payload_json", "resolution_json"])
		.execute();
	return JSON.stringify(rows);
}

it("erasing an undone source removes its note from the keeper's Google send question", async () => {
	const { ctx, control, personId: keeper, resourceName } = await setup();
	const source = await add(person(ching, { note: "S secret note" }));
	await mergePeople(ctx, keeper, source, "owner");
	// Google changes the note too, so the next send asks in Review.
	control.google.edit(resourceName, { biographies: [{ value: "台中" }] });
	expect(await send()).toMatchObject({ conflicts: 1 });
	expect(await reviewText()).toContain("S secret note");

	await undoMergePeople(ctx, source, "owner");
	expect(
		await ctx.db.selectFrom("review_item").select("id").where("status", "=", "open").execute(),
	).toEqual([]);
	await deletePerson(ctx, source, { deleteCards: true }, "owner");
	expect(await reviewText()).not.toContain("S secret note");
});

it("erasing an undone source removes its phone number from the keeper's incoming Google question", async () => {
	const { ctx, control, personId: keeper, resourceName } = await setup();
	const source = await add(person(ching, { contacts: [contact("mobile", "0911-555-666")] }));
	await mergePeople(ctx, keeper, source, "owner");
	expect(await send()).toMatchObject({ updated: 1 });
	// Google replaces the number that the merge sent.
	control.google.edit(resourceName, { phoneNumbers: [{ value: "+886 922 000 111" }] });
	expect(await receive()).toMatchObject({ changed: 1 });
	expect(await reviewText()).toMatch(/911.?555.?666/);

	await undoMergePeople(ctx, source, "owner");
	expect(
		await ctx.db.selectFrom("review_item").select("id").where("status", "=", "open").execute(),
	).toEqual([]);
	await deletePerson(ctx, source, { deleteCards: true }, "owner");
	expect(await reviewText()).not.toMatch(/911.?555.?666/);
	expect(await receive()).toMatchObject({ changed: 1 });
	expect(await reviewText()).toContain("922 000 111");
	expect(await reviewText()).not.toMatch(/911.?555.?666/);
});

async function undoSentNote() {
	const data = await setup(person(david, { note: "Keeper note" }));
	const { ctx, personId: keeper } = data;
	const source = await add(person(ching, { note: "S secret note" }));
	await mergePeople(ctx, keeper, source, "owner");
	expect(await send()).toMatchObject({ updated: 1 });
	expect((await link(keeper)).baseline_json).toContain("S secret note");
	await undoMergePeople(ctx, source, "owner");
	return { ...data, source };
}

it.each([true, false])(
	"sends the keeper's own note after undo with permanent deletion %s",
	async (erase) => {
		const { ctx, control, personId, resourceName, source } = await undoSentNote();
		if (erase) {
			await deletePerson(ctx, source, { deleteCards: true }, "owner");
			expect((await link(personId)).baseline_json).not.toContain("S secret note");
		} else await archivePerson(ctx, source, "owner");
		expect(await reviewText()).not.toContain("S secret note");
		const start = control.requests.length;
		const result = await send();
		const requests = control.requests.slice(start).map((r) => `${r.method} ${r.path}`);

		expect(result).toMatchObject({ updated: 1, conflicts: 0 });
		expect(requests).toEqual([
			"POST /token",
			"GET /v1/contactGroups",
			"GET /v1/people:batchGet",
			"POST /v1/people:batchUpdateContacts",
		]);
		expect(control.google.contacts.get(resourceName)?.biographies).toMatchObject([
			{ value: "Keeper note" },
		]);
		expect(await reviewText()).not.toContain("S secret note");
	},
);

it("asks before overwriting a Google edit after erasure and only offers the keeper's note", async () => {
	const { ctx, source, control, resourceName } = await undoSentNote();
	await deletePerson(ctx, source, { deleteCards: true }, "owner");
	control.google.edit(resourceName, { biographies: [{ value: "Edited in Google" }] });
	const start = updates().length;
	expect(await send()).toMatchObject({ conflicts: 1, updated: 0 });
	expect(updates()).toHaveLength(start);
	const { row, payload } = await question("google_conflict");
	expect(payload.mine.notes).toBe("Keeper note");
	expect(payload.google.notes).toBe("Edited in Google");
	expect(await reviewText()).not.toContain("S secret note");
	await answerGoogle(ctx, row, {
		action: "google_conflict",
		decision: "send_mine",
		hash: payload.hash,
		etag: payload.etag,
	});
	expect(control.google.contacts.get(resourceName)?.biographies).toMatchObject([
		{ value: "Keeper note" },
	]);
});

it("erasing an undone source removes its note from an answered Google question", async () => {
	const { ctx, control, personId: keeper, resourceName } = await setup();
	const source = await add(person(ching, { note: "S secret note" }));
	await mergePeople(ctx, keeper, source, "owner");
	control.google.edit(resourceName, { biographies: [{ value: "台中" }] });
	expect(await send()).toMatchObject({ conflicts: 1 });
	const {
		row,
		payload: { etag, hash },
	} = await question("google_conflict");
	await answerGoogle(ctx, row, { action: "google_conflict", decision: "keep_google", etag, hash });
	expect(
		await ctx.db
			.selectFrom("review_item")
			.select("status")
			.where("id", "=", row.id)
			.executeTakeFirst(),
	).toEqual({ status: "resolved" });

	await undoMergePeople(ctx, source, "owner");
	await deletePerson(ctx, source, { deleteCards: true }, "owner");
	expect(await reviewText()).not.toContain("S secret note");
});

it("dismisses a refreshed conflict but preserves the keeper's matching text after undo", async () => {
	const { ctx, personId: keeper, row, resourceName, control } = await conflict();
	const source = await add(person(ching, { note: "Private paragraph" }));
	await mergePeople(ctx, keeper, source, "owner");
	expect(await send()).toMatchObject({ conflicts: 1 });
	expect((await question("google_conflict")).row.id).toBe(row.id);
	expect((await getReviewRow(ctx.db, row.id)).payload_json).toContain("Private paragraph");
	await undoMergePeople(ctx, source, "owner");
	expect((await getReviewRow(ctx.db, row.id)).status).toBe("dismissed");
	await savePerson(
		ctx,
		keeper,
		{ edit: person(david, { note: "Private paragraph" }), baseUpdatedAt: null },
		"owner",
	);
	control.google.edit(resourceName, { biographies: [{ value: "Changed again" }] });
	await archivePerson(ctx, source, "owner");
	expect(await send()).toMatchObject({ conflicts: 1 });
	const current = await question("google_conflict");
	expect(current.payload.mine.notes).toBe("Private paragraph");
	expect(current.row.id).toBe(row.id);
	await deletePerson(ctx, source, { deleteCards: true }, "owner");
	expect(await getReviewRow(ctx.db, row.id)).toEqual(current.row);
});

it("removes a verified merged phone on send and leaves a Google-only number alone", async () => {
	const { ctx, control, personId, resourceName } = await setup();
	control.google.edit(resourceName, { phoneNumbers: [{ value: "+886 922 000 111" }] });
	const source = await add(person(ching, { contacts: [contact("mobile", "0911-555-666")] }));
	await mergePeople(ctx, personId, source, "owner");
	expect(await send()).toMatchObject({ updated: 1 });
	expect(control.google.contacts.get(resourceName)?.phoneNumbers).toHaveLength(2);
	await undoMergePeople(ctx, source, "owner");
	await deletePerson(ctx, source, { deleteCards: true }, "owner");
	expect((await link(personId)).baseline_json).not.toMatch(/911.?555.?666/);
	expect(await send()).toMatchObject({ conflicts: 0, updated: 1 });
	expect(control.google.contacts.get(resourceName)?.phoneNumbers).toEqual([
		{ value: "+886 922 000 111" },
	]);
	expect(await receive()).toMatchObject({ changed: 1 });
	expect(await reviewText()).toContain("922 000 111");
	expect(await reviewText()).not.toMatch(/911.?555.?666/);
});

async function mergedNote() {
	const data = await setup(person(david, { note: "Keeper note" }));
	const source = await add(
		person(ching, { note: "S secret note", contacts: [contact("mobile", "0911-555-666")] }),
	);
	const record = await mergePeople(data.ctx, data.personId, source, "owner");
	return { ...data, source, record };
}

it.each(["send", "answer"] as const)(
	"refuses undo and permanent deletion during a Google %s read",
	async (kind) => {
		const { ctx, control, client, personId, source, resourceName, record } = await mergedNote();
		control.google.edit(resourceName, { biographies: [{ value: "Edited in Google" }] });
		const answering = kind === "answer";
		if (answering) expect(await send()).toMatchObject({ conflicts: 1 });
		const start = control.requests.length;
		control.enqueue({}, {}, { hold: "read" });
		const running = answering
			? question("google_conflict").then(({ row, payload }) =>
					answerGoogle(ctx, row, {
						action: "google_conflict",
						decision: "later",
						hash: payload.hash,
						etag: payload.etag,
					}),
				)
			: send();
		await held(control, "read");
		try {
			for (const [path, method, data] of [
				[`${source}/unmerge`, "POST", { mergeId: record.mergeId }],
				[personId, "DELETE", { deleteCards: false }],
				[personId, "DELETE", { deleteCards: true }],
			] as const) {
				const response = await client.request(`/api/people/${path}`, {
					method,
					body: JSON.stringify(data),
				});
				expect(response.status).toBe(503);
				expect(await response.json()).toEqual({ error: busy });
			}
		} finally {
			control.release("read");
			await running;
		}
		expect(requestsSince(start)).toEqual(
			answering
				? ["POST /token", "GET /v1/people:batchGet", "GET /v1/contactGroups"]
				: readRequests,
		);
		const { row, payload } = await question("google_conflict");
		expect(payload.mine.notes).toContain("S secret note");
		await undoMergePeople(ctx, source, "owner");
		expect((await getReviewRow(ctx.db, row.id)).status).toBe("dismissed");
		await deletePerson(ctx, source, { deleteCards: true }, "owner");
		expect(await reviewText()).not.toContain("S secret note");
		const next = control.requests.length;
		await send();
		expect(requestsSince(next)).toEqual(readRequests);
		expect(await reviewText()).not.toContain("S secret note");
	},
);

it.each([false, true])(
	"repairs an accepted merged update after undo and erasure (expired lease %s)",
	async (expired) => {
		const { ctx, control, advance, personId, source, resourceName, record } = await mergedNote();
		const start = control.requests.length;
		control.enqueue({}, {}, {}, { hold: "update" });
		await queueFinalSendAttempt();
		const sending = googleWorker(ctx).idle();
		await held(control, "update");
		async function erase() {
			await undoMergePeople(ctx, source, "owner");
			await deletePerson(ctx, source, { deleteCards: true }, "owner");
		}
		try {
			expect(requestsSince(start)).toEqual(writeRequests);
			if (expired) {
				advance(46_000);
				await erase();
			} else await expect(undoMergePeople(ctx, source, "owner")).rejects.toMatchObject(busy);
		} finally {
			control.release("update");
			await sending;
		}
		if (!expired) await erase();
		expect(control.requests.at(-1)?.responseStatus).toBe(200);
		const remote = () => control.google.contacts.get(resourceName);
		expect(remote()).toMatchObject({
			biographies: [{ value: "Keeper note\n\nS secret note" }],
			phoneNumbers: [{ value: "+886911555666" }],
		});
		const clean = async () => {
			const json = (await link(personId)).baseline_json;
			expect(json).not.toMatch(/S secret note|911.?555.?666/);
			expect.assert(record.contacts[0]);
			expect(json).not.toContain(record.contacts[0].id);
			expect(await reviewText()).not.toMatch(/S secret note|911.?555.?666/);
		};
		await clean();
		const next = control.requests.length;
		expect(await send()).toMatchObject({ updated: 1, conflicts: 0 });
		expect(requestsSince(next)).toEqual(writeRequests);
		expect(remote()?.biographies).toMatchObject([{ value: "Keeper note" }]);
		expect(remote()?.phoneNumbers ?? []).toEqual([]);
		await clean();
	},
);

it("repairs a late Send mine after erasure without restoring the answered note", async () => {
	const { ctx, control, source, advance, personId, resourceName } = await mergedNote();
	control.google.edit(resourceName, { biographies: [{ value: "Edited in Google" }] });
	expect(await send()).toMatchObject({ conflicts: 1 });
	const { row, payload } = await question("google_conflict");
	control.enqueue({}, {}, {}, { hold: "answer" });
	const answering = answerGoogle(ctx, row, {
		action: "google_conflict",
		decision: "send_mine",
		hash: payload.hash,
		etag: payload.etag,
	});
	await held(control, "answer");
	try {
		expect(control.requests.at(-1)?.path).toBe("/v1/people:batchUpdateContacts");
		await expect(undoMergePeople(ctx, source, "owner")).rejects.toMatchObject(busy);
		advance(46_000);
		await undoMergePeople(ctx, source, "owner");
		await deletePerson(ctx, source, { deleteCards: false }, "owner");
	} finally {
		control.release("answer");
		await expect(answering).rejects.toMatchObject({ code: "conflict" });
	}
	expect((await link(personId)).baseline_json).not.toContain("S secret note");
	expect(control.google.contacts.get(resourceName)?.biographies).toMatchObject([
		{ value: "Keeper note\n\nS secret note" },
	]);
	const next = control.requests.length;
	expect(await send()).toMatchObject({ updated: 1, conflicts: 0 });
	expect(requestsSince(next)).toEqual(writeRequests);
	expect(control.google.contacts.get(resourceName)?.biographies).toMatchObject([
		{ value: "Keeper note" },
	]);
	expect(await reviewText()).not.toContain("S secret note");
});

it("links a late create after erasure and corrects it without creating a duplicate", async () => {
	const { ctx, control, advance } = fixture();
	const keeper = await add(person(david, { note: "Keeper note" }));
	const source = await add(person(ching, { note: "S secret note" }));
	await mergePeople(ctx, keeper, source, "owner");
	control.enqueue({}, {}, { hold: "create" });
	await queueFinalSendAttempt();
	const running = googleWorker(ctx).idle();
	await held(control, "create");
	try {
		expect(control.requests.at(-1)?.path).toBe("/v1/people:batchCreateContacts");
		advance(46_000);
		await undoMergePeople(ctx, source, "owner");
		await deletePerson(ctx, source, { deleteCards: true }, "owner");
	} finally {
		control.release("create");
		await running;
	}
	const saved = await link(keeper);
	expect(saved.baseline_json).not.toContain("S secret note");
	const next = control.requests.length;
	expect(await send()).toMatchObject({ created: 0, updated: 1, conflicts: 0 });
	expect(requestsSince(next)).toEqual(writeRequests);
	expect(control.google.contacts.get(saved.resource_name)?.biographies).toMatchObject([
		{ value: "Keeper note" },
	]);
	expect(await reviewText()).not.toContain("S secret note");
});

it("discards the merged conflict after undo takes over an expired Google read", async () => {
	const { ctx, control, advance, source, resourceName } = await mergedNote();
	control.google.edit(resourceName, { biographies: [{ value: "Edited in Google" }] });
	const start = control.requests.length;
	control.enqueue({}, {}, { hold: "read" });
	const id = await queueFinalSendAttempt();
	const running = googleWorker(ctx).idle();
	await held(control, "read");
	try {
		advance(46_000);
		await undoMergePeople(ctx, source, "owner");
		await deletePerson(ctx, source, { deleteCards: false }, "owner");
	} finally {
		control.release("read");
		await running;
	}
	expect(await getJob(ctx.db, id)).toMatchObject({
		status: "failed",
		lastError: googleBusyMessage,
	});
	expect(requestsSince(start)).toEqual(readRequests);
	expect(await reviewText()).not.toContain("S secret note");
	expect(await send()).toMatchObject({ conflicts: 0, updated: 0 });
	expect(await reviewText()).not.toContain("S secret note");
});

const keeperNumber = "+886912111222";
const sourceNumber = "+886911555666";
const replacement = "+886933777888";
const keeperMobile = () => contact("mobile", "0912-111-222");
const sourceMobile = () => contact("mobile", "0911-555-666");
const mobileRow = (value: string) => ({ type: "Mobile", value });

async function mergePhones() {
	const data = await setup(person(david, { contacts: [keeperMobile()] }));
	const source = await add(person(ching, { contacts: [sourceMobile()] }));
	await mergePeople(data.ctx, data.personId, source, "owner");
	expect(await send()).toMatchObject({ updated: 1 });
	expect(data.control.google.contacts.get(data.resourceName)?.phoneNumbers).toEqual([
		mobileRow(keeperNumber),
		mobileRow(sourceNumber),
	]);
	return { ...data, source };
}

it("erases a private note from a send conflict refreshed under its pre-merge id", async () => {
	const { ctx, personId, row } = await conflict();
	const source = await add(person(ching, { note: "Private paragraph" }));
	await mergePeople(ctx, personId, source, "owner");
	expect(await send()).toMatchObject({ conflicts: 1 });
	const refreshed = await question("google_conflict");
	expect(refreshed.row.id).toBe(row.id);
	expect(refreshed.payload.mine.notes).toContain("Private paragraph");
	await undoMergePeople(ctx, source, "owner");
	await deletePerson(ctx, source, { deleteCards: true }, "owner");
	expect(await reviewText()).not.toContain("Private paragraph");
});

it.each(["local", "Google"])(
	"preserves a pre-merge question with the source note in the %s text",
	async (side) => {
		const { ctx, personId, control, resourceName } = await setup();
		await ctx.db
			.updateTable("person")
			.set({ note: side === "local" ? "Met at Expo 2025, call in May" : "Call in May" })
			.execute();
		control.google.edit(resourceName, {
			biographies: [{ value: side === "local" ? "Google" : "Met at Expo 2025, call in May" }],
		});
		expect(await send()).toMatchObject({ conflicts: 1 });
		const { row } = await question("google_conflict");
		const source = await add(person(ching, { note: "Met at Expo" }));
		await mergePeople(ctx, personId, source, "owner");
		await undoMergePeople(ctx, source, "owner");
		expect(await getReviewRow(ctx.db, row.id)).toEqual(row);
		await deletePerson(ctx, source, { deleteCards: true }, "owner");
		expect(await getReviewRow(ctx.db, row.id)).toEqual(row);
	},
);

it.each(["take", "received"] as const)(
	"erases a phone shown only in the %s comparison",
	async (side) => {
		const { ctx, control, personId, resourceName, source } = await mergePhones();
		control.google.edit(resourceName, {
			phoneNumbers: [{ type: "Work", value: keeperNumber }, mobileRow(replacement)],
		});
		// A competing label edit makes the send ask about the phones.
		await savePerson(
			ctx,
			personId,
			{
				edit: person(david, { contacts: [{ ...keeperMobile(), label: "Office" }] }),
				baseUpdatedAt: null,
			},
			"owner",
		);
		if (side === "take") expect(await send()).toMatchObject({ conflicts: 1 });
		else expect(await receive()).toMatchObject({ changed: 1 });
		const { payload } = await question("google_conflict");
		expect(JSON.stringify(payload[side]?.before)).toContain(sourceNumber);
		expect(JSON.stringify({ ...payload, [side]: undefined })).not.toContain(sourceNumber);
		await undoMergePeople(ctx, source, "owner");
		await deletePerson(ctx, source, { deleteCards: true }, "owner");
		expect(await reviewText()).not.toContain(sourceNumber);
	},
);

it("dismisses an incoming question reopened with a merged phone under its pre-merge id", async () => {
	const { ctx, control, resourceName, personId } = await setup();
	control.google.edit(resourceName, { emailAddresses: [{ value: "mail@example.com" }] });
	await receive();
	const { row, payload } = await question("google_update");
	const source = await add(person(ching, { contacts: [sourceMobile()] }));
	// An open incoming question blocks sends. Resolve the email before sending the merge.
	await answerGoogle(ctx, row, {
		action: "google_update",
		decision: "keep_mine",
		hash: payload.hash,
		etag: payload.etag,
	});
	await mergePeople(ctx, personId, source, "owner");
	expect(await send()).toMatchObject({ updated: 1 });
	control.google.edit(resourceName, { phoneNumbers: [mobileRow(replacement)] });
	expect(await receive()).toMatchObject({ changed: 1 });
	const refreshed = await question("google_update");
	expect(refreshed.row.id).toBe(row.id);
	expect(refreshed.row.payload_json).toContain(sourceNumber);
	await undoMergePeople(ctx, source, "owner");
	expect((await getReviewRow(ctx.db, row.id)).status).toBe("dismissed");
	await deletePerson(ctx, source, { deleteCards: true }, "owner");
	expect(await reviewText()).not.toContain(sourceNumber);
});

async function sendWithLog(write: boolean) {
	const { control } = fixture();
	const start = control.requests.length;
	const result = await send();
	const requests = control.requests.slice(start).map(({ method, path }) => `${method} ${path}`);
	expect(requests).toEqual([
		"POST /token",
		"GET /v1/contactGroups",
		"GET /v1/people:batchGet",
		...(write ? ["POST /v1/people:batchUpdateContacts"] : []),
	]);
	return result;
}

it("asks before replacing a Google-only biography promoted over the merged one", async () => {
	const { ctx, control, resourceName, personId } = await setup(person(david, { note: "Keeper" }));
	const extra = { value: "Additional biography" };
	control.google.edit(resourceName, { biographies: [{ value: "Keeper" }, extra] });
	const source = await add(person(ching, { note: "Private paragraph" }));
	await mergePeople(ctx, personId, source, "owner");
	expect(await send()).toMatchObject({ updated: 1 });
	await undoMergePeople(ctx, source, "owner");
	await deletePerson(ctx, source, { deleteCards: true }, "owner");
	control.google.edit(resourceName, { biographies: [extra] });
	expect(await sendWithLog(false)).toMatchObject({ conflicts: 1 });
	expect(control.google.contacts.get(resourceName)?.biographies).toEqual([extra]);
});

it("removes only the written occurrence when Google has two identical phones", async () => {
	const { ctx, control, resourceName, source, personId } = await mergePhones();
	const rows = [mobileRow(keeperNumber), mobileRow(sourceNumber), mobileRow(sourceNumber)];
	control.google.edit(resourceName, { phoneNumbers: rows });
	await undoMergePeople(ctx, source, "owner");
	await deletePerson(ctx, source, { deleteCards: true }, "owner");
	expect(await sendWithLog(true)).toMatchObject({ conflicts: 0 });
	expect(control.google.contacts.get(resourceName)?.phoneNumbers).toEqual(rows.slice(0, 2));
	expect((await link(personId)).baseline_json).not.toContain(sourceNumber);
});

it("does not count one Google phone twice when one of two merged copies disappears", async () => {
	const { ctx, control, resourceName, personId } = await setup();
	const source = await add(
		person(ching, {
			identities: ["East", "West"].map((latin) =>
				identity({ latin }, [], { contacts: [sourceMobile()] }),
			),
		}),
	);
	await mergePeople(ctx, personId, source, "owner");
	expect(await send()).toMatchObject({ updated: 1 });
	expect(control.google.contacts.get(resourceName)?.phoneNumbers).toEqual([
		mobileRow(sourceNumber),
		mobileRow(sourceNumber),
	]);
	await undoMergePeople(ctx, source, "owner");
	await deletePerson(ctx, source, { deleteCards: true }, "owner");
	control.google.edit(resourceName, { phoneNumbers: [mobileRow(sourceNumber)] });
	expect(await sendWithLog(false)).toMatchObject({ conflicts: 1 });
	expect(control.google.contacts.get(resourceName)?.phoneNumbers).toEqual([
		mobileRow(sourceNumber),
	]);
});

async function retireSource(source: string, erase: boolean) {
	const { ctx } = fixture();
	if (erase) await deletePerson(ctx, source, { deleteCards: true }, "owner");
	else await archivePerson(ctx, source, "owner");
}

it.each([false, true])(
	"honors a declined job change after undoing a department fill (erase %s)",
	async (erase) => {
		const role = (latin: string, department = "") =>
			identity({ latin }, [{ latin: "Director" }], {
				department: { local: "", latin: department },
			});
		const { ctx, control, resourceName, personId } = await setup(
			person(david, { identities: [role("North")] }),
		);
		const source = await add(person(ching, { identities: [role("South", "Private Dept")] }));
		await savePerson(
			ctx,
			personId,
			{ edit: person(david, { identities: [role("South")] }), baseUpdatedAt: null },
			"owner",
		);
		await mergePeople(ctx, personId, source, "owner");
		const past = [{ name: "North", title: "VP" }];
		control.google.edit(resourceName, { organizations: past });
		expect(await send()).toMatchObject({ conflicts: 1 });
		const {
			row,
			payload: { hash, etag },
		} = await question("google_conflict");
		await answerGoogle(ctx, row, {
			action: "google_conflict",
			decision: "keep_google",
			hash,
			etag,
		});
		const prior = JSON.parse((await link(personId)).baseline_json).organizations;
		expect(prior.keptPastJob).toBe(true);
		expect(prior.mine[0].department).toBe("Private Dept");
		await undoMergePeople(ctx, source, "owner");
		await retireSource(source, erase);
		const saved = JSON.parse((await link(personId)).baseline_json).organizations;
		expect(saved.keptPastJob).toBe(true);
		expect(saved.updateTime).toEqual(prior.updateTime);
		if (erase) expect(JSON.stringify(saved)).not.toContain("Private Dept");
		expect(await sendWithLog(false)).toMatchObject({ conflicts: 1 });
		expect(control.google.contacts.get(resourceName)?.organizations).toEqual(past);
	},
);

it.each([false, true])(
	"keeps the agreement for the keeper's numbers on send and receive (erase %s)",
	async (erase) => {
		const { ctx, control, source, resourceName, personId } = await mergePhones();
		const prior = JSON.parse((await link(personId)).baseline_json).phoneNumbers;
		await undoMergePeople(ctx, source, "owner");
		control.google.edit(resourceName, {
			phoneNumbers: [mobileRow(replacement), mobileRow(sourceNumber)],
		});
		await retireSource(source, erase);
		if (erase) {
			const saved = JSON.parse((await link(personId)).baseline_json).phoneNumbers;
			expect(saved.contactIds).toEqual([prior.contactIds[0]]);
			expect(saved.updateTime).toEqual(prior.updateTime);
			expect(JSON.stringify(saved)).not.toContain(sourceNumber);
		}
		expect(await sendWithLog(true)).toMatchObject({ conflicts: 0 });
		expect(control.google.contacts.get(resourceName)?.phoneNumbers).toEqual([
			mobileRow(replacement),
		]);
		expect(await receive()).toMatchObject({ changed: 1 });
		expect(await reviewText()).toContain(keeperNumber);
		expect(await reviewText()).toContain(replacement);
	},
);

for (const erase of [false, true]) {
	it.each(["removed", "changed"])(
		`receives the keeper's %s phone with its old value (erase ${erase})`,
		async (action) => {
			const { ctx, control, resourceName, source } = await mergePhones();
			await undoMergePeople(ctx, source, "owner");
			control.google.edit(resourceName, {
				phoneNumbers: [
					...(action === "changed" ? [mobileRow(replacement)] : []),
					mobileRow(sourceNumber),
				],
			});
			await retireSource(source, erase);
			expect(await receive()).toMatchObject({ changed: 1 });
			const { payload } = await question("google_conflict");
			expect(JSON.stringify(payload.received?.before)).toContain(keeperNumber);
			if (action === "changed")
				expect(JSON.stringify(payload.received?.after)).toContain(replacement);
			expect(JSON.stringify(payload.received)).not.toContain(sourceNumber);
		},
	);
}

it.each([false, true])(
	"leaves the keeper's deleted phone out of Google after undo (erase %s)",
	async (erase) => {
		const { ctx, control, resourceName, source } = await mergePhones();
		await undoMergePeople(ctx, source, "owner");
		control.google.edit(resourceName, { phoneNumbers: [mobileRow(sourceNumber)] });
		await retireSource(source, erase);
		expect(await sendWithLog(true)).toMatchObject({ conflicts: 0 });
		expect(control.google.contacts.get(resourceName)?.phoneNumbers).toEqual([]);
		expect(await receive()).toMatchObject({ changed: 1 });
		expect(await reviewText()).toContain(keeperNumber);
	},
);

it.each([false, true])(
	"asks before restoring a deleted job after undoing a department fill (erase %s)",
	async (erase) => {
		const acme = (department = "") =>
			identity({ local: "艾克米", latin: "Acme" }, [{ local: "組長", latin: "Lead" }], {
				isPrimary: true,
				department: { local: department, latin: department },
			});
		const { ctx, control, personId, resourceName } = await setup(
			person(david, { identities: [acme()] }),
		);
		const source = await add(person(ching, { identities: [acme("Private Dept")] }));
		await mergePeople(ctx, personId, source, "owner");
		expect(await send()).toMatchObject({ updated: 1 });
		await undoMergePeople(ctx, source, "owner");
		control.google.edit(resourceName, { organizations: [] });
		await retireSource(source, erase);
		if (erase) expect((await link(personId)).baseline_json).not.toContain("Private Dept");
		expect(await sendWithLog(false)).toMatchObject({ conflicts: 1 });
		expect(control.google.contacts.get(resourceName)?.organizations).toEqual([]);
		expect(await receive()).toMatchObject({ changed: 1 });
		const { payload } = await question("google_conflict");
		expect(JSON.stringify(payload.received?.before)).toContain("組長 Lead");
		if (erase) expect(await reviewText()).not.toContain("Private Dept");
	},
);

it.each([false, true])(
	"receives a replacement again when undo dismissed the first question and send ran first (erase %s)",
	async (erase) => {
		const { ctx, control, source, resourceName, personId } = await mergePhones();
		const changed = [mobileRow(keeperNumber), mobileRow(replacement)];
		control.google.edit(resourceName, { phoneNumbers: changed });
		expect(await receive()).toMatchObject({ changed: 1 });
		const { row } = await question("google_update");
		await undoMergePeople(ctx, source, "owner");
		expect((await getReviewRow(ctx.db, row.id)).status).toBe("dismissed");
		await retireSource(source, erase);
		const result = await sendWithLog(false);
		expect(result?.conflicts).toBe(1);
		const { payload } = await question("google_conflict");
		expect(JSON.stringify(payload.google)).toContain(replacement);
		expect(JSON.stringify(payload.mine)).not.toContain(sourceNumber);
		const baseline = (await link(personId)).baseline_json;
		expect(baseline).not.toContain(replacement);
		if (erase) expect(baseline).not.toContain(sourceNumber);
		expect(control.google.contacts.get(resourceName)?.phoneNumbers).toEqual(changed);
		expect(await receive()).toMatchObject({ changed: 1 });
		expect(await reviewText()).toContain(replacement);
	},
);

it.each([false, true])(
	"asks before removing the relabelled merged phone (erase %s)",
	async (erase) => {
		const { ctx, control, source, resourceName, personId } = await mergePhones();
		await undoMergePeople(ctx, source, "owner");
		const rows = [mobileRow(keeperNumber), { value: sourceNumber, type: "Work" }];
		control.google.edit(resourceName, { phoneNumbers: rows });
		await retireSource(source, erase);
		expect(await sendWithLog(false)).toMatchObject({ conflicts: 1 });
		expect(control.google.contacts.get(resourceName)?.phoneNumbers).toEqual(rows);
		const { payload, row } = await question("google_conflict");
		expect(JSON.stringify(payload.mine)).not.toContain(sourceNumber);
		expect(JSON.stringify(payload.google)).toContain("Work");
		if (erase) expect((await link(personId)).baseline_json).not.toContain(sourceNumber);
		await answerGoogle(ctx, row, {
			action: "google_conflict",
			decision: "send_mine",
			hash: payload.hash,
			etag: payload.etag,
		});
		expect(control.google.contacts.get(resourceName)?.phoneNumbers).toEqual([
			mobileRow(keeperNumber),
		]);
		expect((await link(personId)).baseline_json).not.toContain(sourceNumber);
	},
);

async function mergeRole(withTitle = false) {
	const data = await setup();
	const source = await add(
		person(ching, {
			identities: [
				identity({ latin: "Secret Corp" }, withTitle ? [{ latin: "Engineer" }] : [], {
					isPrimary: true,
					department: { local: "", latin: "Skunkworks" },
				}),
			],
		}),
	);
	await mergePeople(data.ctx, data.personId, source, "owner");
	expect(await send()).toMatchObject({ updated: 1 });
	expect((await link(data.personId)).baseline_json).toContain("Skunkworks");
	return { ...data, source };
}

it.each([false, true])(
	"erases the whole moved role and removes it on send (has title %s)",
	async (withTitle) => {
		const { ctx, personId, resourceName, control, source } = await mergeRole(withTitle);
		await undoMergePeople(ctx, source, "owner");
		await retireSource(source, true);
		expect((await link(personId)).baseline_json).not.toMatch(/Secret Corp|Skunkworks|Engineer/);
		expect(await sendWithLog(true)).toMatchObject({ conflicts: 0 });
		expect(control.google.contacts.get(resourceName)?.organizations).toEqual([]);
	},
);

it.each(["title", "destination"])(
	"closes a question showing a transferred role through a %s and rejects its stale answer",
	async (kind) => {
		const { ctx, control, resourceName, source, personId } = await mergeRole();
		control.google.edit(
			resourceName,
			kind === "title"
				? { organizations: [{ name: "Secret Corp", department: "Skunkworks", title: "CTO" }] }
				: { emailAddresses: [{ type: "work", value: "mail@example.com" }] },
		);
		expect(await receive()).toMatchObject({ changed: 1 });
		const { row, payload } = await question("google_update");
		expect(row.payload_json).toContain("Secret Corp");
		if (kind === "destination") {
			expect(payload.received?.destinations[0]?.role).toBe("Secret Corp");
			expect(JSON.stringify({ ...payload, received: undefined })).not.toContain("Secret Corp");
		}
		await undoMergePeople(ctx, source, "owner");
		expect((await getReviewRow(ctx.db, row.id)).status).toBe("dismissed");
		await expect(
			answerGoogle(ctx, row, {
				action: "google_update",
				decision: "take_google",
				hash: payload.hash,
				etag: payload.etag,
			}),
		).rejects.toMatchObject({ code: "conflict" });
		expect(
			await ctx.db.selectFrom("identity").select("id").where("person_id", "=", personId).execute(),
		).toEqual([]);
		await retireSource(source, true);
		expect(await reviewText()).not.toMatch(/Secret Corp|Skunkworks/);
	},
);

it("erases a question asked from the agreement after undo and before the next send", async () => {
	const { ctx, control, resourceName, source } = await mergePhones();
	await undoMergePeople(ctx, source, "owner");
	control.google.edit(resourceName, {
		phoneNumbers: [mobileRow(keeperNumber), mobileRow(replacement)],
	});
	expect(await receive()).toMatchObject({ changed: 1 });
	expect(await reviewText()).toContain(sourceNumber);
	await retireSource(source, true);
	expect(await reviewText()).not.toContain(sourceNumber);
	expect(await receive()).toMatchObject({ changed: 1 });
});

it.each([false, true])(
	"preserves the keeper's job and question when only the other job has a shorter title (erase %s)",
	async (erase) => {
		const { ctx, control, resourceName, personId, original } = await setup(
			person(david, {
				identities: [
					identity(
						{ local: "艾克米", latin: "Acme" },
						[{ local: "總經理", latin: "General Manager" }],
						{ isPrimary: true, department: { latin: "Sales", local: "" } },
					),
				],
			}),
		);
		const source = await add(
			person(ching, {
				identities: [
					identity({ latin: "Other Co" }, [{ local: "經理", latin: "Manager" }], {
						isPrimary: true,
						department: { latin: "Sales", local: "" },
					}),
				],
			}),
		);
		await mergePeople(ctx, personId, source, "owner");
		control.google.edit(resourceName, { organizations: [] });
		expect(await receive()).toMatchObject({ changed: 1 });
		const { row } = await question("google_conflict");
		expect(row.payload_json).toContain("總經理 General Manager");
		await undoMergePeople(ctx, source, "owner");
		await retireSource(source, erase);
		expect(await getReviewRow(ctx.db, row.id)).toEqual(row);
		expect((await link(personId)).baseline_json).toBe(original.baseline_json);
		expect(await send()).toMatchObject({ conflicts: 0 });
		expect(control.google.contacts.get(resourceName)?.organizations).toEqual([]);
	},
);

it.each([false, true])(
	"keeps an edited address through an export language switch after undo (erase %s)",
	async (erase) => {
		const { ctx, control, resourceName, personId } = await setup(
			person(david, { contacts: [contact("address", "台北", { valueLatin: "Taipei" })] }),
		);
		const source = await add(person(ching, { contacts: [contact("address", "新竹")] }));
		await mergePeople(ctx, personId, source, "owner");
		await send();
		const before = JSON.parse((await link(personId)).baseline_json).addresses;
		await undoMergePeople(ctx, source, "owner");
		await retireSource(source, erase);
		const saved = JSON.parse((await link(personId)).baseline_json).addresses;
		expect(saved.language).toBe("zh-TW");
		expect(saved.updateTime).toBe(before.updateTime);
		const address = (streetAddress: string) => ({
			type: "Home",
			streetAddress,
			formattedValue: streetAddress,
		});
		control.google.edit(resourceName, {
			addresses: [address("台中"), address("Taipei"), address("新竹")],
		});
		await writeSetting(ctx.db, ctx.now().toISOString(), "preferences", {
			...(await readSetting(ctx.db, "preferences")),
			language: "en",
		});
		expect(await send()).toMatchObject({ conflicts: 0 });
		expect(control.google.contacts.get(resourceName)?.addresses).toEqual([
			address("台中"),
			address("Taipei"),
		]);
		expect(await receive()).toMatchObject({ changed: 1 });
		expect(await reviewText()).toContain("台北");
	},
);

it("removes a filled name and a custom phone label without retaining their text", async () => {
	const { ctx, personId, resourceName, control } = await setup(person({ local: david.local }));
	const source = await add(
		person(ching, { contacts: [{ ...sourceMobile(), label: "Private line" }] }),
	);
	await mergePeople(ctx, personId, source, "owner");
	await send();
	expect((await link(personId)).baseline_json).toContain("Private line");
	await undoMergePeople(ctx, source, "owner");
	await retireSource(source, true);
	expect((await link(personId)).baseline_json).not.toMatch(/Meiching|Private line|911555666/);
	expect(await send()).toMatchObject({ conflicts: 0 });
	expect(control.google.contacts.get(resourceName)?.phoneNumbers).toEqual([]);
	expect((await link(personId)).baseline_json).not.toMatch(/Meiching|Private line|911555666/);
});

it("asks when both the merged and the extra biography disappear", async () => {
	const { ctx, control, personId, resourceName } = await setup(person(david, { note: "Keeper" }));
	control.google.edit(resourceName, {
		biographies: [{ value: "Keeper" }, { value: "Additional biography" }],
	});
	const source = await add(person(ching, { note: "Private paragraph" }));
	await mergePeople(ctx, personId, source, "owner");
	await send();
	await undoMergePeople(ctx, source, "owner");
	await retireSource(source, true);
	control.google.edit(resourceName, { biographies: [] });
	expect(await sendWithLog(false)).toMatchObject({ conflicts: 1 });
});

it.each([false, true])(
	"does not send the keeper's longer title back after an unsent merge (erase %s)",
	async (erase) => {
		const { ctx, control, resourceName, personId, original } = await setup(
			person(david, {
				identities: [
					identity({ latin: "Acme", local: "艾克米" }, [
						{ local: "總經理", latin: "General Manager" },
					]),
				],
			}),
		);
		const source = await add(
			person(ching, {
				identities: [identity({ latin: "Other Co" }, [{ local: "經理", latin: "Manager" }])],
			}),
		);
		await mergePeople(ctx, personId, source, "owner");
		await undoMergePeople(ctx, source, "owner");
		control.google.edit(resourceName, { organizations: [] });
		await retireSource(source, erase);
		expect((await link(personId)).baseline_json).toBe(original.baseline_json);
		expect(await sendWithLog(false)).toMatchObject({ conflicts: 0 });
		expect(control.google.contacts.get(resourceName)?.organizations).toEqual([]);
	},
);

it("erases a moved title on an existing role and keeps the keeper's job", async () => {
	const { ctx, control, personId, resourceName } = await setup(
		person(david, { identities: [identity({ latin: "Acme" }, [])] }),
	);
	const source = await add(
		person(ching, { identities: [identity({ latin: "Acme" }, [{ latin: "Confidential title" }])] }),
	);
	const merge = await mergePeople(ctx, personId, source, "owner");
	expect(merge.titles).toHaveLength(1);
	await send();
	expect((await link(personId)).baseline_json).toContain("Confidential title");
	await undoMergePeople(ctx, source, "owner");
	await retireSource(source, true);
	expect((await link(personId)).baseline_json).not.toContain("Confidential title");
	expect(await sendWithLog(true)).toMatchObject({ conflicts: 0 });
	expect(control.google.contacts.get(resourceName)?.organizations).toEqual([
		{ name: "Acme", title: "", department: "" },
	]);
});

it("recognizes a whole role in an agreement written before role IDs", async () => {
	const { ctx, personId, source } = await mergeRole();
	const saved = JSON.parse((await link(personId)).baseline_json);
	delete saved.organizations.roleId;
	delete saved.organizations.titleIds;
	await ctx.db
		.updateTable("google_link")
		.set({ baseline_json: JSON.stringify(saved) })
		.where("person_id", "=", personId)
		.execute();
	await undoMergePeople(ctx, source, "owner");
	await retireSource(source, true);
	expect((await link(personId)).baseline_json).not.toMatch(/Secret Corp|Skunkworks/);
	expect(await sendWithLog(true)).toMatchObject({ conflicts: 0 });
});

it("removes a post-undo preview that proposes removing an unchanged merged phone", async () => {
	const { ctx, control, resourceName, source } = await mergePhones();
	await undoMergePeople(ctx, source, "owner");
	control.google.edit(resourceName, {
		phoneNumbers: [mobileRow(replacement), mobileRow(sourceNumber)],
	});
	expect(await receive()).toMatchObject({ changed: 1 });
	const { payload } = await question("google_conflict");
	expect(JSON.stringify(payload.google)).toContain(sourceNumber);
	await retireSource(source, true);
	expect(await reviewText()).not.toContain(sourceNumber);
});

it("keeps a Google-only biography first when the merged biography moves to second place", async () => {
	const { ctx, personId, control, resourceName, source } = await undoSentNote();
	await retireSource(source, true);
	const biographies = [
		{ value: "Owner's new primary note" },
		{ value: "Keeper note\n\nS secret note", contentType: "TEXT_PLAIN" },
	];
	control.google.edit(resourceName, { biographies });
	expect(await sendWithLog(false)).toMatchObject({ conflicts: 1 });
	expect(control.google.contacts.get(resourceName)?.biographies).toEqual(biographies);
	expect(JSON.stringify((await question("google_conflict")).payload.take?.before)).not.toContain(
		"S secret note",
	);
	const {
		row,
		payload: { etag, hash },
	} = await question("google_conflict");
	await answerGoogle(ctx, row, { action: "google_conflict", decision: "send_mine", etag, hash });
	expect(control.google.contacts.get(resourceName)?.biographies).toMatchObject([
		{ value: "Keeper note" },
		biographies[1],
	]);
	expect((await link(personId)).baseline_json).not.toContain("S secret note");
});

it("asks about a missing merged row even when all keeper rows match", async () => {
	const { ctx, source, control, resourceName } = await mergePhones();
	await undoMergePeople(ctx, source, "owner");
	await retireSource(source, true);
	control.google.edit(resourceName, { phoneNumbers: [mobileRow(keeperNumber)] });
	expect(await sendWithLog(false)).toMatchObject({ conflicts: 1 });
	expect((await question("google_conflict")).row.payload_json).not.toContain(sourceNumber);
});

it("honors Keep Google's without recording a relabelled erased number", async () => {
	const { ctx, source, control, resourceName, personId } = await mergePhones();
	await undoMergePeople(ctx, source, "owner");
	await retireSource(source, true);
	const rows = [mobileRow(keeperNumber), { type: "Conference desk", value: sourceNumber }];
	control.google.edit(resourceName, { phoneNumbers: rows });
	expect(await sendWithLog(false)).toMatchObject({ conflicts: 1 });
	expect((await link(personId)).baseline_json).not.toContain(sourceNumber);
	const {
		row,
		payload: { hash, etag },
	} = await question("google_conflict");
	await answerGoogle(ctx, row, { action: "google_conflict", decision: "keep_google", hash, etag });
	const saved = (await link(personId)).baseline_json;
	expect(saved).not.toContain(sourceNumber);
	expect(JSON.parse(saved).phoneNumbers.google).toEqual([mobileRow(keeperNumber), {}]);
	expect(await sendWithLog(false)).toMatchObject({ unchanged: 1 });
	expect(control.google.contacts.get(resourceName)?.phoneNumbers).toEqual(rows);
});

it("keeps a question about the same department and title at a different employer", async () => {
	const sales = (latin: string) =>
		identity({ latin }, [{ latin: "Manager" }], { department: { latin: "Sales", local: "" } });
	const { ctx, control, personId, resourceName } = await setup(
		person(david, {
			identities: [{ ...sales("Acme"), isPrimary: true }, identity({ latin: "Beta" }, [])],
		}),
	);
	const source = await add(person(ching, { identities: [sales("Beta")] }));
	const transfer = await mergePeople(ctx, personId, source, "owner");
	expect(transfer.titles).toHaveLength(1);
	control.google.edit(resourceName, { organizations: [] });
	await receive();
	const { row } = await question("google_conflict");
	expect(row.payload_json).toContain("Acme");
	await undoMergePeople(ctx, source, "owner");
	await retireSource(source, true);
	expect(await getReviewRow(ctx.db, row.id)).toEqual(row);
});

it.each([false, true])(
	"does not send the new job over a kept past job from a whole moved role (erase %s)",
	async (erase) => {
		const { ctx, control, personId, resourceName, source } = await mergeRole();
		const edit = await snapshotPersonEdit(ctx.db, personId);
		expect.assert(edit);
		for (const role of edit.identities) role.isPrimary = false;
		edit.identities.push(
			identity({ latin: "New employer" }, [{ latin: "Lead" }], { isPrimary: true }),
		);
		await savePerson(ctx, personId, { edit, baseUpdatedAt: null }, "owner");
		const past = [{ name: "Secret Corp", department: "Skunkworks", title: "VP" }];
		control.google.edit(resourceName, { organizations: past });
		expect(await sendWithLog(false)).toMatchObject({ conflicts: 1 });
		const {
			row,
			payload: { hash, etag },
		} = await question("google_conflict");
		await answerGoogle(ctx, row, {
			action: "google_conflict",
			decision: "keep_google",
			hash,
			etag,
		});
		await undoMergePeople(ctx, source, "owner");
		await retireSource(source, erase);
		const declined = JSON.parse((await link(personId)).baseline_json).organizations;
		expect(await sendWithLog(false)).toMatchObject({ conflicts: 0 });
		const saved = (await link(personId)).baseline_json;
		expect(declined.keptPastJob).toBe(true);
		expect(JSON.parse(saved).organizations).toEqual(declined);
		if (erase) expect(saved).not.toMatch(/Secret Corp|Skunkworks/);
		expect(control.google.contacts.get(resourceName)?.organizations).toEqual(past);
	},
);

it.each([false, true])(
	"treats a missing managed phone as a conflict on receive (matching keeper edit %s)",
	async (matching) => {
		const { ctx, source, control, resourceName, personId } = await mergePhones();
		await undoMergePeople(ctx, source, "owner");
		await retireSource(source, true);
		if (matching) {
			const edit = await snapshotPersonEdit(ctx.db, personId);
			const mobile = edit?.contacts[0];
			expect.assert(edit && mobile);
			mobile.value = replacement;
			await savePerson(ctx, personId, { edit, baseUpdatedAt: null }, "owner");
		}
		control.google.edit(resourceName, {
			phoneNumbers: matching
				? [mobileRow(replacement)]
				: [mobileRow(keeperNumber), mobileRow(replacement)],
		});
		expect(await receive()).toMatchObject({ changed: 1 });
		const { row, payload } = await question("google_conflict");
		expect(JSON.stringify(payload.received?.after)).toContain(replacement);
		expect(row.payload_json).not.toContain(sourceNumber);
	},
);

it("preserves a declined job move when a matching promotion needs no write", async () => {
	const { ctx, personId, resourceName, control } = await setup(
		person(david, { identities: [identity({ latin: "North" }, [{ latin: "Director" }])] }),
	);
	await ctx.db.updateTable("organization").set({ name_latin: "South" }).execute();
	const past = { name: "North", title: "VP" };
	control.google.edit(resourceName, { organizations: [past] });
	expect(await send()).toMatchObject({ conflicts: 1 });
	const {
		row,
		payload: { hash, etag },
	} = await question("google_conflict");
	await answerGoogle(ctx, row, { action: "google_conflict", decision: "keep_google", hash, etag });
	await ctx.db.updateTable("identity_title").set({ title_latin: "Chair" }).execute();
	const jobs = [past, { name: "South", title: "Chair" }];
	control.google.edit(resourceName, { organizations: jobs });
	expect(await sendWithLog(false)).toMatchObject({ conflicts: 0 });
	expect(JSON.parse((await link(personId)).baseline_json).organizations).toMatchObject({
		keptPastJob: true,
		google: jobs,
	});
	expect(await receive()).toMatchObject({ changed: 0 });
	await ctx.db.updateTable("identity_title").set({ title_latin: "CEO" }).execute();
	expect(await sendWithLog(false)).toMatchObject({ conflicts: 1 });
	expect(control.google.contacts.get(resourceName)?.organizations).toEqual(jobs);
});

async function renameEmployer(personId: string) {
	const { ctx } = fixture();
	const id = (await snapshotPersonEdit(ctx.db, personId))?.identities[0]?.organizationId;
	expect.assert(id);
	const org = await getOrganization(ctx.db, id);
	await saveOrganization(
		ctx,
		id,
		{ ...org, baseUpdatedAt: org.updatedAt, name: { local: "", latin: "South Holdings" } },
		"owner",
	);
}

const south = (department = "", titles = ["Director"]) =>
	identity(
		{ latin: "South" },
		titles.map((latin) => ({ latin })),
		{ isPrimary: true, department: { local: "", latin: department } },
	);

async function removeMarkers(personId: string) {
	const saved = JSON.parse((await link(personId)).baseline_json);
	for (const key of ["names", "organizations", "biographies"]) {
		const field = saved[key];
		for (const k of ["written", "split", "noteLength", "summaryIds", "roleId", "titleIds"])
			delete field[k];
	}
	await fixture()
		.ctx.db.updateTable("google_link")
		.set({ baseline_json: JSON.stringify(saved) })
		.where("person_id", "=", personId)
		.execute();
}

it.each([false, true])(
	"erases filled scripts and departments after both renames (legacy %s)",
	async (legacy) => {
		const { ctx, personId, control, resourceName } = await setup(
			person({ local: david.local }, { identities: [south()] }),
		);
		const source = await add(person(ching, { identities: [south("Private Dept")] }));
		await mergePeople(ctx, personId, source, "owner");
		await send();
		if (legacy) await removeMarkers(personId);
		await undoMergePeople(ctx, source, "owner");
		const edit = await snapshotPersonEdit(ctx.db, personId);
		expect.assert(edit);
		edit.name.local = "王小明";
		await savePerson(ctx, personId, { edit, baseUpdatedAt: null }, "owner");
		await renameEmployer(personId);
		control.google.edit(resourceName, {
			names: [{ familyName: "王大明 (Google)" }],
			organizations: [{ name: "South", title: "Chief" }],
		});
		expect(await receive()).toMatchObject({ changed: 1 });
		const before = await reviewText();
		expect(before).toContain("Meiching Lin");
		expect(before).toContain("Private Dept");
		await retireSource(source, true);
		const saved = JSON.parse((await link(personId)).baseline_json);
		expect(JSON.stringify(saved)).not.toMatch(/Meiching|Private Dept/);
		expect(saved.organizations.google).toEqual([{ name: "South", title: "Director" }]);
		expect(await reviewText()).not.toMatch(/Meiching|Private Dept/);
		expect(await receive()).toMatchObject({ changed: 1 });
		expect(await reviewText()).not.toMatch(/Meiching|Private Dept/);
	},
);

it.each(["Moved to the Taipei office", "Taipei", "Office\n\nTaipei"])(
	"preserves the keeper's later note and comparison for %s",
	async (note) => {
		const { ctx, personId, control, resourceName } = await setup(
			person(david, { note: "Hsinchu" }),
		);
		const source = await add(person(ching, { note: "Taipei" }));
		await mergePeople(ctx, personId, source, "owner");
		await send();
		await undoMergePeople(ctx, source, "owner");
		await savePerson(
			ctx,
			personId,
			{ edit: person(david, { note }), baseUpdatedAt: null },
			"owner",
		);
		await archivePerson(ctx, source, "owner");
		expect(await send()).toMatchObject({ updated: 1 });
		const before = await link(personId);
		control.google.edit(resourceName, { biographies: [{ value: "Changed in May" }] });
		expect(await receive()).toMatchObject({ changed: 1 });
		const { row, payload } = await question("google_update");
		expect(JSON.stringify(payload.received?.before)).toContain(JSON.stringify(note));
		await retireSource(source, true);
		expect((await link(personId)).baseline_json).toBe(before.baseline_json);
		expect(await getReviewRow(ctx.db, row.id)).toEqual(row);
	},
);

it.each([false, true])(
	"keeps a shared number question from a keeper agreement after undo (answered %s)",
	async (answered) => {
		const { ctx, personId, control, resourceName } = await setup(
			person(david, { contacts: [sourceMobile()] }),
		);
		const source = await add(person(ching, { contacts: [{ ...sourceMobile(), label: "Desk" }] }));
		const merge = await mergePeople(ctx, personId, source, "owner");
		expect(merge.contacts).toHaveLength(1);
		await undoMergePeople(ctx, source, "owner");
		control.google.edit(resourceName, { phoneNumbers: [mobileRow(replacement)] });
		expect(await receive()).toMatchObject({ changed: 1 });
		const { row, payload } = await question("google_update");
		expect(row.payload_json).toContain(sourceNumber);
		if (answered)
			await answerGoogle(ctx, row, {
				action: "google_update",
				decision: "keep_mine",
				etag: payload.etag,
				hash: payload.hash,
			});
		const saved = await getReviewRow(ctx.db, row.id);
		const token = (await readSetting(ctx.db, "googleRun")).syncToken;
		expect(token).toBeTruthy();
		await retireSource(source, true);
		expect(await getReviewRow(ctx.db, row.id)).toEqual(saved);
		expect((await readSetting(ctx.db, "googleRun")).syncToken).toBe(token);
	},
);

it("keeps the keeper contact ID when a moved contact has the same number", async () => {
	const { ctx, personId, original } = await setup(person(david, { contacts: [sourceMobile()] }));
	const source = await add(person(ching, { contacts: [{ ...sourceMobile(), label: "Desk" }] }));
	await mergePeople(ctx, personId, source, "owner");
	await send();
	expect(JSON.parse((await link(personId)).baseline_json).phoneNumbers.mine).toHaveLength(2);
	await undoMergePeople(ctx, source, "owner");
	await retireSource(source, true);
	const phones = JSON.parse((await link(personId)).baseline_json).phoneNumbers;
	const own = JSON.parse(original.baseline_json).phoneNumbers;
	expect(phones.mine).toEqual(own.mine);
	expect(phones.contactIds).toEqual(own.contactIds);
	expect(phones.google).toContainEqual(own.google[0]);
});

it("keeps the role ID across two deletions of filled job columns", async () => {
	const { ctx, personId, original } = await setup(person(david, { identities: [south("", [])] }));
	const first = await add(person(ching, { identities: [south("Private Dept", [])] }));
	const second = await add(person({ latin: "Morgan" }, { identities: [south()] }));
	await mergePeople(ctx, personId, first, "owner");
	await mergePeople(ctx, personId, second, "owner");
	await send();
	await undoMergePeople(ctx, second, "owner");
	await undoMergePeople(ctx, first, "owner");
	await retireSource(second, true);
	const job = JSON.parse((await link(personId)).baseline_json).organizations;
	expect(job.roleId).toBe(JSON.parse(original.baseline_json).organizations.roleId);
	expect(job.google).toEqual([{ name: "South", department: "Private Dept" }]);
	await retireSource(first, true);
	expect(JSON.parse((await link(personId)).baseline_json).organizations.google).toEqual([
		{ name: "South" },
	]);
});

it("uses title IDs to keep an equal title on the keeper's own role", async () => {
	const { ctx } = fixture();
	const personId = await add(person(david, { identities: [south("Sales")] }));
	const source = await add(person(ching, { identities: [south("Design")] }));
	const merge = await mergePeople(ctx, personId, source, "owner");
	expect(merge.identities).toHaveLength(1);
	await send();
	const before = JSON.parse((await link(personId)).baseline_json).organizations;
	await undoMergePeople(ctx, source, "owner");
	await retireSource(source, true);
	expect(JSON.parse((await link(personId)).baseline_json).organizations).toEqual(before);
});

it("finds a whole moved role by ID after its employer changes before sending", async () => {
	const { ctx, personId } = await setup();
	const source = await add(person(ching, { identities: [south("", [])] }));
	await mergePeople(ctx, personId, source, "owner");
	await renameEmployer(personId);
	await send();
	expect((await link(personId)).baseline_json).toContain("South Holdings");
	await undoMergePeople(ctx, source, "owner");
	await retireSource(source, true);
	expect((await link(personId)).baseline_json).not.toContain("South Holdings");
});

it.each(["mixed titles", "different department", "indistinguishable job"])(
	"handles a legacy job with %s beside a moved role",
	async (scenario) => {
		const role = south(
			scenario === "different department" ? "Sales" : "",
			scenario === "mixed titles" ? ["Director", "Lead"] : ["Director"],
		);
		const { ctx, personId } = await setup(
			person(david, { identities: [{ ...role, startDate: "2022-02-02" }] }),
		);
		await removeMarkers(personId);
		const source = await add(
			person(ching, { identities: [{ ...south(), startDate: "2023-03-03" }] }),
		);
		const merge = await mergePeople(ctx, personId, source, "owner");
		expect(merge.identities).toHaveLength(1);
		await undoMergePeople(ctx, source, "owner");
		await retireSource(source, true);
		const job = JSON.parse((await link(personId)).baseline_json).organizations;
		expect(job.google).toEqual(
			scenario === "indistinguishable job"
				? [{}]
				: [{ name: "South", department: role.department.latin }],
		);
	},
);

it("redacts a filled department shown only in a secondary role summary", async () => {
	const { ctx, personId } = await setup(
		person(david, {
			identities: [
				identity({ latin: "North" }, [], { isPrimary: true }),
				{ ...south(), isPrimary: false },
			],
		}),
	);
	const source = await add(person(ching, { identities: [south("Private Dept")] }));
	await mergePeople(ctx, personId, source, "owner");
	await send();
	const saved = JSON.parse((await link(personId)).baseline_json);
	expect(saved.biographies.mine[0].value).toContain("South — Private Dept");
	expect(JSON.stringify(saved.organizations)).not.toContain("Private Dept");
	await undoMergePeople(ctx, source, "owner");
	await retireSource(source, true);
	expect((await link(personId)).baseline_json).not.toContain("Private Dept");
});

it("erases a filled phonetic name from the agreement and Review", async () => {
	const { ctx, personId, control, resourceName } = await setup();
	const source = await add(person(ching, { reading: "Private reading" }));
	await mergePeople(ctx, personId, source, "owner");
	await send();
	expect((await link(personId)).baseline_json).toContain("Private reading");
	await undoMergePeople(ctx, source, "owner");
	control.google.edit(resourceName, { names: [{ familyName: "Changed" }] });
	await receive();
	expect(await reviewText()).toContain("Private reading");
	await retireSource(source, true);
	expect((await link(personId)).baseline_json).not.toContain("Private reading");
	expect(await reviewText()).not.toContain("Private reading");
});

it("cleans an old agreement inherited by another keeper after undo", async () => {
	const { ctx, personId, source, control, resourceName } = await undoSentNote();
	const next = await add(person({ latin: "Taylor" }));
	const merge = await mergePeople(ctx, next, personId, "owner");
	expect(merge.googleLinkBeforeMerge?.baseline_json).toContain("S secret note");
	control.google.edit(resourceName, { biographies: [{ value: "Replacement" }] });
	await receive();
	expect(await reviewText()).toContain("S secret note");
	await retireSource(source, true);
	const snapshot = await ctx.db
		.selectFrom("change_log")
		.select("after_json")
		.where("group_id", "=", merge.mergeId)
		.where("entity_type", "=", "merge")
		.executeTakeFirstOrThrow();
	expect(snapshot.after_json).not.toContain("S secret note");
	expect((await link(next)).baseline_json).not.toContain("S secret note");
	expect(await reviewText()).not.toContain("S secret note");
	await undoMergePeople(ctx, personId, "owner");
	expect((await link(personId)).baseline_json).not.toContain("S secret note");
});

it("forgets unmarked contact and job rows when old history has only moved IDs", async () => {
	const { ctx, personId, control, resourceName } = await setup(
		person(david, { identities: [south("", [])] }),
	);
	const source = await add(person(ching, { identities: [south()], contacts: [sourceMobile()] }));
	const merge = await mergePeople(ctx, personId, source, "owner");
	expect(merge.titles).toHaveLength(1);
	await send();
	await undoMergePeople(ctx, source, "owner");
	await removeMarkers(personId);
	const saved = JSON.parse((await link(personId)).baseline_json);
	delete saved.phoneNumbers.contactIds;
	delete saved.phoneNumbers.written;
	delete saved.phoneNumbers.returned;
	await ctx.db
		.updateTable("google_link")
		.set({ baseline_json: JSON.stringify(saved) })
		.where("person_id", "=", personId)
		.execute();
	const row = await ctx.db
		.selectFrom("change_log")
		.select(["id", "after_json"])
		.where("group_id", "=", merge.mergeId)
		.where("entity_type", "=", "merge")
		.executeTakeFirstOrThrow();
	const old = JSON.parse(row.after_json ?? "{}");
	delete old.originals;
	await ctx.db
		.updateTable("change_log")
		.set({ after_json: JSON.stringify(old) })
		.where("id", "=", row.id)
		.execute();
	await retireSource(source, true);
	expect((await link(personId)).baseline_json).not.toMatch(/Director|911555666/);
	control.google.edit(resourceName, {
		phoneNumbers: [mobileRow(replacement)],
		organizations: [{ name: "South", title: "Chief" }],
	});
	expect(await receive()).toMatchObject({ changed: 1 });
	expect(await reviewText()).not.toMatch(/Director|911555666/);
});
