import { beforeEach, expect, it } from "vitest";
import { googleFixture } from "../../../test/helpers/google.ts";
import { person } from "../../../test/helpers/people.ts";
import { held } from "../../../tools/mock-upstream/testkit.ts";
import type { GoogleImportApply } from "../../shared/api.ts";
import { googleBusyMessage } from "../../shared/google.ts";
import { deletePerson } from "../domain/lifecycle.ts";
import { savePerson } from "../domain/people.ts";
import { getReviewRow, reviewPayload } from "../domain/review.ts";
import { readSetting, writeSetting } from "../domain/settings.ts";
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
import { readBaseline } from "./mapping.ts";
import { answerGoogle, sendAgainGoogle } from "./sync.ts";

const fixture = googleFixture();

beforeEach(async () => {
	await fixture().connect();
});

async function add(latin: string) {
	const edit = person({ latin });
	return (await savePerson(fixture().ctx, null, { edit, baseUpdatedAt: null }, "owner")).id;
}

function link(personId: string) {
	return fixture()
		.ctx.db.selectFrom("google_link")
		.selectAll()
		.where("person_id", "=", personId)
		.executeTakeFirstOrThrow();
}

async function reservation(personId: string) {
	return readBaseline((await link(personId)).baseline_json).sharedReservation;
}

async function send() {
	const { ctx } = fixture();
	const { id } = await queueSend(ctx);
	await googleWorker(ctx).idle();
	expect((await googleStatus(ctx)).last).toMatchObject({ jobId: id, error: null });
}

async function queueFullRead() {
	const { ctx } = fixture();
	const run = await readSetting(ctx.db, "googleRun");
	await writeSetting(ctx.db, ctx.now().toISOString(), "googleRun", {
		...run,
		syncToken: undefined,
	});
	return queueReceive(ctx);
}

async function fullRead() {
	const { ctx } = fixture();
	const { id } = await queueFullRead();
	await googleWorker(ctx).idle();
	const { lastReceive } = await googleStatus(ctx);
	expect(lastReceive).toMatchObject({ jobId: id, error: null });
	return lastReceive;
}

async function importJob(input: GoogleImportApply | null = null) {
	const { ctx } = fixture();
	const { id } = await queueGoogleImport(ctx, input);
	await googleWorker(ctx).idle();
	const job = await googleImportJob(ctx.db, id);
	expect(job.status).toBe("done");
	return job;
}

function question(personId: string) {
	return fixture()
		.ctx.db.selectFrom("review_item")
		.selectAll()
		.where("person_id", "=", personId)
		.where("status", "=", "open")
		.where("kind", "=", "google_deleted")
		.executeTakeFirstOrThrow();
}

async function stop(personId: string) {
	const row = await question(personId);
	await answerGoogle(fixture().ctx, row, {
		action: "google_deleted",
		decision: "stop",
		...reviewPayload(row, "google_deleted"),
	});
	return row.id;
}

async function folded() {
	const { control } = fixture();
	const personId = await add("David Wang");
	const owner = await add("Meiching Lin");
	await send();
	const resourceName = (await link(personId)).resource_name;
	const target = (await link(owner)).resource_name;
	control.google.fold(resourceName, target);
	expect(await fullRead()).toMatchObject({ changed: 1, unlinked: 0 });
	expect(reviewPayload(await question(personId), "google_deleted")).toEqual({
		resourceName,
		mergedWith: { personId: owner, resourceName: target },
	});
	return { ...fixture(), personId, owner, resourceName, target };
}

function expire(name: string) {
	const { google } = fixture().control;
	google.edit(name, {});
	google.deleteContact(name);
}

async function detached(stopped = true) {
	const data = await folded();
	const { ctx, control, target, personId, owner } = data;
	if (stopped) await stop(personId);
	const renamed = control.google.rename(target);
	await deletePerson(ctx, owner, { deleteCards: false }, "owner");
	expect(await reservation(personId)).toBe(target);
	return { ...data, renamed, alias: (await link(personId)).resource_name };
}

it("recovers an expired reservation from the folded name without retargeting the pending question", async () => {
	const { ctx, control, target, renamed, alias, personId } = await detached(false);
	expire(target);
	const pending = await question(personId);
	const contact = control.google.contacts.get(renamed);
	expect((await importJob()).count).toBe(0);
	expect(await ctx.db.selectFrom("google_import").select("resource_name").execute()).toEqual([]);
	expect(await reservation(personId)).toBe(renamed);
	expect(await fullRead()).toMatchObject({ changed: 0, unlinked: 0 });
	await send();
	expect(control.google.contacts.get(renamed)).toEqual(contact);
	expect((await link(personId)).resource_name).toBe(alias);
	expect(await question(personId)).toEqual(pending);
});

it("keeps an unresolved reservation and rechecks the folded name before applying a preview", async () => {
	const { ctx, control, personId, target, resourceName, renamed } = await detached();
	expire(target);
	expire(resourceName);
	expect((await importJob()).count).toBe(1);
	const { previewId } = await readGooglePreview(ctx.db);
	expect(await fullRead()).toMatchObject({ unlinked: 1 });
	expect(await reservation(personId)).toBe(target);
	// Google can identify the survivor again, without a change to its etag.
	control.google.edit(resourceName, {});
	control.google.fold(resourceName, renamed);
	const { report } = await importJob({ previewId, decisions: [{ position: 1, action: "new" }] });
	expect(report).toMatchObject({
		created: [],
		skipped: [1],
		notices: [{ position: 1, reason: "resource_linked" }],
	});
	expect(await reservation(personId)).toBe(renamed);
});

it("counts and offers both contacts when the folded name belongs to a separate contact again", async () => {
	const { control, personId, target, resourceName } = await detached();
	control.google.edit(resourceName, { names: [{ givenName: "David" }] });
	expire(target);
	expect(await fullRead()).toMatchObject({ unlinked: 2 });
	expect((await importJob()).count).toBe(2);
	expect(await reservation(personId)).toBe(target);
});

it("imports the separate contact when the shared name expires after preview", async () => {
	const { ctx, control, personId, resourceName, renamed } = await detached();
	control.google.edit(resourceName, { names: [{ givenName: "David" }] });
	expect((await importJob()).count).toBe(1);
	expect(await reservation(personId)).toBe(renamed);
	const { previewId } = await readGooglePreview(ctx.db);
	control.google.rename(renamed);
	expire(renamed);
	const { report } = await importJob({ previewId, decisions: [{ position: 1, action: "new" }] });
	expect(report).toMatchObject({ created: [{ position: 1 }], skipped: [], notices: [] });
	expect(await reservation(personId)).toBe(renamed);
});

it("recovers only the alias whose own folded name still resolves", async () => {
	const { ctx, control, owner, target, personId } = await folded();
	const other = await add("Ember Moss");
	await send();
	const lost = (await link(other)).resource_name;
	control.google.fold(lost, target);
	await fullRead();
	const renamed = control.google.rename(target);
	await deletePerson(ctx, owner, { deleteCards: false }, "owner");
	expire(target);
	expire(lost);
	expect(await fullRead()).toMatchObject({ unlinked: 0 });
	expect(await reservation(personId)).toBe(renamed);
	expect(await reservation(other)).toBe(target);
});

it.each(["create", "resume"])(
	"keeps Stop history and the current link after Send again chooses %s",
	async (outcome) => {
		const { ctx, control, personId, owner, resourceName } = await folded();
		const id = await stop(personId);
		// The original name now either belongs to a distinct contact or is gone.
		control.google.edit(resourceName, { names: [{ givenName: "David" }] });
		if (outcome === "create") control.google.deleteContact(resourceName);
		expect(await sendAgainGoogle(ctx, { personId })).toMatchObject({ outcome });
		if (outcome === "create") await send();
		const current = await link(personId);
		expect(current.deleted_in_google).toBe(0);
		expect(current.resource_name === resourceName).toBe(outcome === "resume");
		const answered = await getReviewRow(ctx.db, id);
		expect(answered.status).toBe("resolved");
		expect(JSON.parse(answered.resolution_json ?? "null")).toEqual({ decision: "stop" });
		await deletePerson(ctx, owner, { deleteCards: false }, "owner");
		expect(await link(personId)).toEqual(current);
		expect(await getReviewRow(ctx.db, id)).toEqual({
			...answered,
			payload_json: JSON.stringify({ resourceName }),
		});
		expect(
			JSON.stringify(await ctx.db.selectFrom("review_item").selectAll().execute()),
		).not.toContain(owner);
	},
);

it("moves a reservation when Send again follows another person's renamed link", async () => {
	const { ctx, control, personId, renamed, alias } = await detached();
	const other = await add("Ember Moss");
	await send();
	const name = (await link(other)).resource_name;
	control.google.deleteContact(name);
	await send();
	await stop(other);
	control.google.edit(name, { names: [{ givenName: "Ember" }] });
	control.google.fold(renamed, name);
	await fullRead();
	expect(await reservation(personId)).toBe(name);
	const latest = control.google.rename(name);
	expect(await sendAgainGoogle(ctx, { personId: other })).toMatchObject({ outcome: "resume" });
	expect((await link(other)).resource_name).toBe(latest);
	expect(await reservation(personId)).toBe(latest);
	expect(await link(personId)).toMatchObject({ resource_name: alias, deleted_in_google: 1 });
});

it("does not count a reservation-only lookup as a contact missing from the full listing", async () => {
	const { ctx, control, personId, renamed } = await detached();
	// The listing lags behind batchGet. No live link requested the omitted contact.
	control.enqueue({}, { value: { connections: [], nextSyncToken: "next" } });
	const before = await ctx.db.selectFrom("review_item").selectAll().execute();
	expect(await fullRead()).toMatchObject({ changed: 0, deleted: 0, unlinked: 0 });
	expect(await reservation(personId)).toBe(renamed);
	expect(await ctx.db.selectFrom("review_item").selectAll().execute()).toEqual(before);
});

it("rejects the recovered name when another lease holder takes over during lookup", async () => {
	const { ctx, control, advance, target, personId } = await detached();
	expire(target);
	control.enqueue({}, {}, {}, { hold: "fallback" });
	const { id } = await queueFullRead();
	await ctx.db.updateTable("job").set({ max_attempts: 1 }).where("id", "=", id).execute();
	const running = googleWorker(ctx).idle();
	await held(control, "fallback");
	try {
		expect(control.requests.at(-1)?.path).toBe("/v1/people:batchGet");
		advance(46_000);
		await sendAgainGoogle(ctx, { personId, preview: true });
	} finally {
		control.release("fallback");
		await running;
	}
	expect(await getJob(ctx.db, id)).toMatchObject({
		status: "failed",
		lastError: googleBusyMessage,
	});
	expect(await reservation(personId)).toBe(target);
});

it("does not save a recovered reservation after cancellation during lookup", async () => {
	const { ctx, control, target, personId } = await detached();
	expire(target);
	control.enqueue({}, {}, {}, { hold: "fallback" });
	await queueFullRead();
	const running = googleWorker(ctx).idle();
	await held(control, "fallback");
	try {
		await cancelSend(ctx);
	} finally {
		control.release("fallback");
		await running;
	}
	expect((await googleStatus(ctx)).lastReceive?.cancelled).toBe(true);
	expect(await reservation(personId)).toBe(target);
});

it("does not try the alias target after a failed reservation request", async () => {
	const { ctx, control, target, personId } = await detached();
	const start = control.requests.length;
	control.enqueue({}, {}, { status: 403 });
	const { id } = await queueFullRead();
	await googleWorker(ctx).idle();
	expect((await getJob(ctx.db, id)).status).toBe("failed");
	expect(
		control.requests.slice(start).filter((r) => r.path === "/v1/people:batchGet"),
	).toHaveLength(1);
	expect(await reservation(personId)).toBe(target);
});

it("keeps the preview and reservation when the folded-name recheck is malformed", async () => {
	const { ctx, control, advance, personId, target, resourceName, renamed } = await detached();
	expire(target);
	expire(resourceName);
	expect((await importJob()).count).toBe(1);
	const { previewId } = await readGooglePreview(ctx.db);
	control.google.edit(resourceName, {});
	control.google.fold(resourceName, renamed);
	control.google.nextBatchGet = { name: resourceName, patch: { memberships: "broken" } };
	const { id } = await queueGoogleImport(ctx, {
		previewId,
		decisions: [{ position: 1, action: "new" }],
	});
	await googleWorker(ctx).idle();
	expect(await getJob(ctx.db, id)).toMatchObject({
		status: "queued",
		lastError: expect.stringContaining("upstream_failed/malformed"),
	});
	expect(await reservation(personId)).toBe(target);
	expect((await readGooglePreview(ctx.db)).previewId).toBe(previewId);
	advance(6000);
	await googleWorker(ctx).idle();
	expect(await googleImportJob(ctx.db, id)).toMatchObject({
		status: "done",
		report: { created: [], skipped: [1] },
	});
	expect(await reservation(personId)).toBe(renamed);
});
