import { createWriteStream, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { googleLeaseFixture } from "../../../test/helpers/google-lease.ts";
import { contact, identity, person, wangDaming } from "../../../test/helpers/people.ts";
import { createTestRuntime } from "../../../test/helpers/runtime.ts";
import { held } from "../../../tools/mock-upstream/testkit.ts";
import { editFromDetail } from "../../shared/edit.ts";
import { newId } from "../../shared/ids.ts";
import { GOOGLE_REVIEW_KINDS } from "../../shared/vocab.ts";
import { writeTransaction } from "../db/util.ts";
import { restoreInstallationBackup, writeInstallationBackup } from "../domain/backup.ts";
import { archivePerson, restorePerson } from "../domain/lifecycle.ts";
import { mergePeople, undoMergePeople } from "../domain/merge.ts";
import { getPerson, savePerson } from "../domain/people.ts";
import { getReviewRow, reviewPayload } from "../domain/review.ts";
import { readSetting, writeSetting } from "../domain/settings.ts";
import { googleStatus, googleWorker, queueGoogleImport, queueSend } from "./jobs.ts";
import { linkIdentity, mergedHash } from "./mapping.ts";
import { answerGoogle, sendAgainGoogle, startOverGoogle } from "./sync.ts";
import * as writes from "./update-writes.ts";

const { fixture, add, send, receive, finish, questions, link, duringHold } = googleLeaseFixture();
const update = "/v1/people:batchUpdateContacts";
const create = "/v1/people:batchCreateContacts";
const markers = {
	name: "LilacHarrier",
	nickname: "MysticOriole",
	organization: "Seagrass Works",
	title: "Moonstone Curator",
	phone: "+12025550176",
	email: "topaz@example.org",
	website: "https://azurite.example.org",
	address: "43 Saffron Gardens",
	note: "Collect violet flower specimens",
};
const source = () =>
	add(
		person(
			{ latin: markers.name },
			{
				nickname: markers.nickname,
				note: markers.note,
				identities: [identity({ latin: markers.organization }, [{ latin: markers.title }])],
				contacts: [
					contact("mobile", markers.phone),
					contact("email", markers.email),
					contact("website", markers.website),
					contact("address", markers.address),
				],
			},
		),
	);
const merge = (keeper: string, id: string) => mergePeople(fixture().ctx, keeper, id, "owner");
const undo = (id: string) => undoMergePeople(fixture().ctx, id, "owner");
const saved = async (id: string) => JSON.parse((await link(id)).baseline_json);
const open = async (id: string) =>
	(await questions()).filter(
		(q) => q.person_id === id && q.status === "open" && q.kind.startsWith("google_"),
	);

async function stopped(id: string) {
	expect((await link(id)).deleted_in_google).toBe(1);
	expect(await saved(id)).toMatchObject({ reset: true, contributors: [] });
	expect(await open(id)).toEqual([]);
}

async function copies() {
	const rows = await fixture().ctx.db.selectFrom("change_log").select("after_json").execute();
	return rows.flatMap((row) => JSON.parse(row.after_json ?? "null")?.googleLinkBeforeMerge ?? []);
}

// Check all owners and every saved handback, even when this flow only touched one link.
afterEach(async function checkStoppedResets() {
	const live = await fixture().ctx.db.selectFrom("google_link").selectAll().execute();
	for (const row of [...live, ...(await copies())]) {
		if (JSON.parse(row.baseline_json).reset === true) expect(row.deleted_in_google).toBe(1);
	}
});

// Check all statuses and both sides of each question, including unrelated owners.
async function expectErased(...ids: string[]) {
	const { db } = fixture().ctx;
	const links = [
		...(await db.selectFrom("google_link").selectAll().execute()),
		...(await copies()),
	];
	const reviews = await db
		.selectFrom("review_item")
		.select(["kind", "payload_json", "resolution_json"])
		.where("kind", "in", GOOGLE_REVIEW_KINDS)
		.execute();
	for (const row of links) expect(JSON.parse(row.baseline_json).contributors).toBeInstanceOf(Array);
	for (const row of reviews)
		if (row.kind !== "google_deleted")
			expect(JSON.parse(row.payload_json).contributors).toBeInstanceOf(Array);
	const all = JSON.stringify([links, reviews]);
	for (const value of [...ids, ...Object.values(markers)]) expect(all).not.toContain(value);
}
async function deleteOverHttp(id: string) {
	const { client, control } = fixture();
	const count = control.requests.length;
	const result = await client.request(`/api/people/${id}`, { method: "DELETE", body: "{}" });
	expect(result.status).toBe(200);
	expect(control.requests).toHaveLength(count);
	return result.json();
}
async function erase(id: string, ...absorbed: string[]) {
	await deleteOverHttp(id);
	await expectErased(id, ...absorbed);
}
async function pair(createMerged = false) {
	const a = await add(person({ latin: "River" }, { note: "Lunch" }));
	if (!createMerged) await send();
	const b = await source();
	await merge(a, b);
	return { a, b };
}
async function reset() {
	const { a, b } = await pair();
	expect(await send()).toMatchObject({ updated: 1 });
	const before = await link(a);
	const linkId = linkIdentity(before.baseline_json);
	expect(before.baseline_json).toContain(markers.nickname);
	await undo(b);
	const contacts = fixture().control.google.contacts;
	const original = structuredClone(contacts.get(before.resource_name));
	expect(original).toBeDefined();
	await erase(b);
	expect(contacts.get(before.resource_name)).toEqual(original);
	expect(await link(a)).toEqual({
		...before,
		deleted_in_google: 1,
		last_error: "",
		baseline_json: JSON.stringify({
			linkId: JSON.parse(before.baseline_json).linkId,
			reset: true,
			contributors: [],
		}),
	});
	await stopped(a);
	return { a, b, name: before.resource_name, linkId };
}
async function edit(id: string, note: string, nickname?: string) {
	const { ctx } = fixture();
	const current = await getPerson(ctx.db, id);
	await savePerson(
		ctx,
		id,
		{
			baseUpdatedAt: current.updatedAt,
			edit: { ...editFromDetail(current), note, nickname: nickname ?? current.nickname },
		},
		"owner",
	);
}

it("dismisses the open missing-contact question on deletion and refuses the old answer", async () => {
	const { ctx, control } = fixture();
	const { a, b } = await pair();
	await send();
	await undo(b);
	const name = (await link(a)).resource_name;
	const remote = control.google.contacts.get(name);
	expect.assert(remote);
	control.google.deleteContact(name);
	await receive();
	const [question] = await open(a);
	expect.assert(question);
	expect(question.kind).toBe("google_deleted");
	control.google.edit(name, remote);
	const before = structuredClone(control.google.contacts.get(name));
	await erase(b);
	await stopped(a);
	expect(await getReviewRow(ctx.db, question.id)).toMatchObject({
		status: "dismissed",
		resolution_json: '{"reason":"reset"}',
	});
	const start = control.requests.length;
	await expect(
		answerGoogle(ctx, question, {
			action: "google_deleted",
			decision: "recreate",
			resourceName: name,
		}),
	).rejects.toMatchObject({ code: "conflict" });
	expect(control.requests).toHaveLength(start);
	expect(control.google.contacts.get(name)).toEqual(before);
});

it("resets the middle contributor's nested links and copies but leaves another owner untouched", async () => {
	const unrelated = await add();
	const a = await add(person({ latin: "Delta" }));
	await send();
	const before = await link(unrelated);
	const b = await source();
	const c = await add(person({ latin: "Echo" }));
	await merge(b, a);
	await merge(c, b);
	await send();
	await undo(b);
	await undo(a);
	const keeper = await add();
	await merge(keeper, a);
	expect(
		(await copies()).some((row) => JSON.parse(row.baseline_json).contributors.includes(b)),
	).toBe(true);
	await erase(b);
	expect(await saved(keeper)).toMatchObject({ reset: true });
	expect(await link(unrelated)).toEqual(before);
	expect((await copies()).some((row) => JSON.parse(row.baseline_json).reset)).toBe(true);
});
it("retains an older nickname's contributor through a later biography write", async () => {
	const { a, b } = await pair();
	await send();
	const prior = await saved(a);
	await undo(b);
	await edit(a, "Monday", markers.nickname);
	await send();
	const later = await saved(a);
	expect(later.biographies.written).not.toEqual(prior.biographies.written);
	expect(prior.nicknames.mine).toEqual([{ value: markers.nickname }]);
	expect(later.nicknames).toEqual(prior.nicknames);
	expect(later.contributors).toContain(b);
	await erase(b);
	await stopped(a);
});
it("reinserts the cleared and stopped saved copy on undo", async () => {
	const { ctx, control } = fixture();
	const { a, b } = await pair();
	await send();
	await undo(b);
	control.enqueue({}, { status: 403 });
	expect(await send()).toMatchObject({ httpStatus: 403 });
	const keeper = await add();
	await merge(keeper, a);
	const before = await link(keeper);
	expect(before.last_error).not.toBe("");
	expect((await copies())[0].last_error).toBe(before.last_error);
	expect(await deleteOverHttp(b)).toEqual({ googleStopped: 1 });
	await expectErased(b);
	expect((await link(keeper)).last_error).toBe("");
	const [copy] = await copies();
	expect(copy).toEqual({
		...before,
		person_id: a,
		deleted_in_google: 1,
		last_error: "",
		baseline_json: JSON.stringify({
			linkId: JSON.parse(before.baseline_json).linkId,
			reset: true,
			contributors: [],
		}),
	});
	await stopped(keeper);
	// Discard the inherited live link. Undo must actually reinsert the saved copy.
	expect(await sendAgainGoogle(ctx, { personId: keeper })).toMatchObject({ outcome: "new" });
	expect(await ctx.db.selectFrom("google_link").selectAll().execute()).toEqual([]);
	await undo(a);
	expect(await link(a)).toEqual(copy);
	await stopped(a);
	const { client } = fixture();
	expect(await (await client.request(`/api/people/${a}`)).json()).toMatchObject({
		googleSyncCleared: true,
	});
	expect((await googleStatus(ctx, true)).stoppedContacts).toMatchObject([
		{ personId: a, googleSyncCleared: true },
	]);
	await expectErased(b);
});
it("counts two live links once each and none on an independent deletion", async () => {
	const { a, b } = await pair(true);
	await send();
	await undo(b);
	const c = await add(person({ latin: "Willow" }));
	await merge(c, b);
	await send();
	await undo(b);
	expect(await deleteOverHttp(b)).toEqual({ googleStopped: 2 });
	await stopped(a);
	await stopped(c);
	expect(await deleteOverHttp(await add())).toEqual({ googleStopped: 0 });
});
it("resets unstamped links and drops legacy value questions even for an unrelated deletion", async () => {
	const { ctx, control } = fixture();
	const a = await add();
	await send();
	const before = await link(a);
	control.google.edit(before.resource_name, { nicknames: [{ value: "Google" }] });
	await receive();
	const [question] = await open(a);
	expect.assert(question);
	const payload = JSON.parse(question.payload_json);
	delete payload.contributors;
	payload.previous = "contributors";
	await ctx.db
		.updateTable("review_item")
		.set({ payload_json: JSON.stringify(payload) })
		.where("id", "=", question.id)
		.execute();
	await writeTransaction(ctx.db, (tx) =>
		tx
			.updateTable("google_link")
			.set({
				baseline_json: '{"linkId":"old","sharedReservation":"people/other","note":"contributors"}',
			})
			.execute(),
	);
	await erase(await source());
	expect(await saved(a)).toEqual({
		linkId: "old",
		sharedReservation: "people/other",
		reset: true,
		contributors: [],
	});
	expect((await questions()).some((q) => q.id === question.id)).toBe(false);
	await stopped(a);
});

async function legacyLink() {
	const id = await add();
	const known = await add(person({ latin: "Willow" }));
	await send();
	const legacy = await saved(id);
	delete legacy.contributors;
	await fixture()
		.ctx.db.updateTable("google_link")
		.set({ baseline_json: JSON.stringify(legacy) })
		.where("person_id", "=", id)
		.execute();
	async function expectStop(owner = id, ...others: string[]) {
		const before = await link(known);
		expect((await saved(owner)).contributors).toEqual([id, ...others].sort());
		expect(await deleteOverHttp(await add())).toEqual({ googleStopped: 1 });
		await stopped(owner);
		expect(await saved(owner)).not.toHaveProperty("contributorsIncomplete");
		expect(await link(known)).toEqual(before);
	}
	return { id, known, name: (await link(id)).resource_name, expectStop };
}

it.each([200, 403])(
	"stops only the legacy link on unrelated deletion after a %i update",
	async (status) => {
		const { id, expectStop } = await legacyLink();
		await edit(id, "Call next week");
		await heldSend(
			update,
			async () => {
				expect(await saved(id)).toMatchObject({ contributors: [id], contributorsIncomplete: true });
			},
			status,
		);
		await expectStop();
	},
);

it("stops only the legacy link after matching Google without dispatch", async () => {
	const { id, name, expectStop } = await legacyLink();
	await edit(id, "Call next week");
	const { control } = fixture();
	control.google.edit(name, {
		biographies: [{ value: "Call next week", contentType: "TEXT_PLAIN" }],
	});
	expect(await send()).toMatchObject({ updated: 1 });
	expect(control.requests.some((r) => r.path === update)).toBe(false);
	await expectStop();
});

it("removes a received preview from an unstamped link before an owner answers", async () => {
	const { ctx, control } = fixture();
	const { id, name } = await legacyLink();
	control.google.edit(name, { nicknames: [{ value: "Fern" }] });
	await receive();
	const [row] = await open(id);
	expect.assert(row);
	expect(JSON.parse(row.payload_json).contributors).toEqual([id]);
	expect(await saved(id)).not.toHaveProperty("contributors");
	expect((await readSetting(ctx.db, "googleRun")).syncToken).toBeTruthy();
	expect(await deleteOverHttp(await add())).toEqual({ googleStopped: 1 });
	await stopped(id);
	expect((await questions()).some((q) => q.id === row.id)).toBe(false);
	expect((await readSetting(ctx.db, "googleRun")).syncToken).toBeUndefined();
});

it("stops only the legacy link after accepting a received change", async () => {
	const { ctx, control } = fixture();
	const { id, known, name, expectStop } = await legacyLink();
	control.google.edit((await link(known)).resource_name, { nicknames: [{ value: "Ivy" }] });
	control.google.edit(name, { nicknames: [{ value: "Fern" }] });
	await receive();
	const [row] = await open(id);
	expect.assert(row);
	const { etag, hash } = reviewPayload(row, "google_update");
	await answerGoogle(ctx, row, { action: "google_update", decision: "take_google", etag, hash });
	expect((await getPerson(ctx.db, id)).nickname).toBe("Fern");
	const independent = await open(known);
	expect(independent).toHaveLength(1);
	await expectStop();
	expect((await questions()).some((q) => q.id === row.id)).toBe(false);
	expect(await open(known)).toEqual(independent);
});

it("removes a legacy extra's deletion question when an unrelated deletion stops its link", async () => {
	const { id, expectStop } = await legacyLink();
	await edit(id, "Call next week");
	expect(await send()).toMatchObject({ updated: 1 });
	const keeper = await add();
	await send();
	await merge(keeper, id);
	await send();
	const row = await extraQuestion(keeper, id);
	await expectStop();
	expect(await open(keeper)).toEqual([]);
	expect((await questions()).some((q) => q.id === row.id)).toBe(false);
});

it("stops only the legacy link after a merge with no field changes", async () => {
	const { id, expectStop } = await legacyLink();
	const member = await add();
	await merge(id, member);
	expect(await send()).toMatchObject({ unchanged: 2, updated: 0 });
	await expectStop(id, member);
});

it("clears the stamped legacy copy for undo but leaves its replacement syncing", async () => {
	const { ctx } = fixture();
	const { id, expectStop } = await legacyLink();
	await edit(id, "Call next week");
	expect(await send()).toMatchObject({ updated: 1 });
	const keeper = await add();
	await merge(keeper, id);
	expect(JSON.parse((await copies())[0].baseline_json)).toMatchObject({
		contributors: [id],
		contributorsIncomplete: true,
	});
	await expectStop(keeper);
	expect(await sendAgainGoogle(ctx, { personId: keeper })).toMatchObject({ outcome: "new" });
	expect(await send()).toMatchObject({ created: 1 });
	const replacement = await link(keeper);
	await undo(id);
	await stopped(id);
	expect(await deleteOverHttp(await add())).toEqual({ googleStopped: 0 });
	expect(await link(keeper)).toEqual(replacement);
});

it("leaves an independent received question answerable", async () => {
	const { ctx, control } = fixture();
	const a = await add();
	await send();
	control.google.edit((await link(a)).resource_name, { nicknames: [{ value: "Flora" }] });
	await receive();
	const [row] = await open(a);
	expect.assert(row);
	await erase(await source());
	expect(await open(a)).toEqual([row]);
	const { etag, hash } = reviewPayload(row, "google_update");
	await answerGoogle(ctx, row, { action: "google_update", decision: "take_google", etag, hash });
	expect((await getPerson(ctx.db, a)).nickname).toBe("Flora");
});
it("removes contributed questions of every status and clears the received cursor", async () => {
	const { ctx, control } = fixture();
	const { a, b } = await pair();
	await send();
	await undo(b);
	control.google.edit((await link(a)).resource_name, { nicknames: [{ value: "Altered" }] });
	await receive();
	const [row] = await open(a);
	expect.assert(row);
	expect(JSON.parse(row.payload_json).received).toBeTruthy();
	expect((await readSetting(ctx.db, "googleRun")).syncToken).toBeTruthy();
	for (const status of ["resolved", "dismissed"] as const)
		await ctx.db
			.insertInto("review_item")
			.values({
				...row,
				id: newId(),
				subject_key: newId(),
				status,
				resolved_at: ctx.now().toISOString(),
				resolution_json: JSON.stringify({ decision: "sent" }),
			})
			.execute();
	await erase(b);
	expect(await questions()).toEqual([]);
	await stopped(a);
	const run = await readSetting(ctx.db, "googleRun");
	expect(run.syncToken).toBeUndefined();
	expect(run.syncParams).toBeUndefined();
});

it.each([false, true])(
	"retains a stopped name on rename without comparing, sending or offering it for import (incremental %s)",
	async (incremental) => {
		const { control, ctx } = fixture();
		const { a, b, name } = await reset();
		if (incremental) await receive();
		const renamed = control.google.rename(name);
		control.google.edit(renamed, { nicknames: [{ value: markers.nickname }] });
		expect(await receive()).toMatchObject({ changed: 0, deleted: 0 });
		expect((await link(a)).resource_name).toBe(name);
		await stopped(a);
		expect(await googleStatus(ctx, true)).toMatchObject({
			stopped: 1,
			stoppedContacts: [{ personId: a, resourceName: name }],
		});
		const start = control.requests.length;
		expect(await send()).toMatchObject({ skipped: 1, updated: 0 });
		expect(control.requests.slice(start)).toEqual([]);
		await finish(await queueGoogleImport(ctx, null));
		expect(await ctx.db.selectFrom("google_import").selectAll().execute()).toEqual([]);
		expect(await ctx.db.selectFrom("person").select("id").execute()).toHaveLength(1);
		const keeper = await add();
		await send();
		await merge(keeper, a);
		await send();
		expect(await open(keeper)).toEqual([]);
		await expectErased(b);
	},
);

it("skips a stopped link through send, full and incremental receive, import preview and apply", async () => {
	const { ctx, control } = fixture();
	const { a, b, name } = await reset();
	const before = await link(a);
	expect(await googleStatus(ctx, true)).toMatchObject({
		stopped: 1,
		stoppedContacts: [{ personId: a, resourceName: name }],
	});
	const start = control.requests.length;
	expect(await send()).toMatchObject({ skipped: 1, updated: 0, created: 0 });
	expect(control.requests).toHaveLength(start);
	expect((await readSetting(ctx.db, "googleRun")).syncToken).toBeUndefined();
	expect(await receive()).toMatchObject({ changed: 0, deleted: 0, unlinked: 0 });
	expect((await readSetting(ctx.db, "googleRun")).syncToken).toBeTruthy();
	control.google.edit(name, { nicknames: [{ value: "RemoteAmethyst" }] });
	expect(await receive()).toMatchObject({ changed: 0, deleted: 0 });
	control.google.edit("people/independent", { names: [{ familyName: "Indigo" }] });
	const preview = await queueGoogleImport(ctx, null);
	await finish(preview);
	const rows = await ctx.db.selectFrom("google_import").selectAll().execute();
	expect(rows).toMatchObject([{ resource_name: "people/independent" }]);
	expect(JSON.stringify(rows)).not.toContain(markers.note);
	await finish(
		await queueGoogleImport(ctx, {
			previewId: preview.id,
			decisions: [{ position: 1, action: "new" }],
		}),
	);
	expect(
		await ctx.db
			.selectFrom("google_link")
			.select("resource_name")
			.where("person_id", "!=", a)
			.execute(),
	).toEqual([{ resource_name: "people/independent" }]);
	expect(await link(a)).toEqual(before);
	expect(await open(a)).toEqual([]);
	expect(
		JSON.stringify([await getPerson(ctx.db, a), await questions(), await saved(a), await copies()]),
	).not.toContain("RemoteAmethyst");
	await expectErased(b);
});

it.each([false, true])(
	"Send again starts a new contact without reading the old one (missing %s)",
	async (missing) => {
		const { ctx, client, control } = fixture();
		const { a, b, name, linkId } = await reset();
		const before = await link(a);
		if (missing) control.google.deleteContact(name);
		const old = structuredClone(control.google.contacts.get(name));
		const start = control.requests.length;
		const request = (options: object) =>
			client.request("/api/google/send-again", {
				method: "POST",
				body: JSON.stringify({ personId: a, resourceName: name, ...options }),
			});
		const result = { personId: a, outcome: "new" };
		expect(await (await request({ preview: true })).json()).toEqual(result);
		expect(control.requests).toHaveLength(start);
		expect((await request({ expected: "resume" })).status).toBe(409);
		expect(await link(a)).toEqual(before);
		expect(await (await request({ expected: "new" })).json()).toEqual(result);
		expect(await ctx.db.selectFrom("google_link").selectAll().execute()).toEqual([]);
		expect((await request({ expected: "new" })).status).toBe(409);
		expect(control.requests).toHaveLength(start);
		expect(await send()).toMatchObject({ created: 1, updated: 0 });
		const fresh = await link(a);
		expect(fresh.resource_name).not.toBe(name);
		expect(linkIdentity(fresh.baseline_json)).not.toBe(linkId);
		expect(await saved(a)).toMatchObject({ contributors: [a] });
		const created = control.google.contacts.get(fresh.resource_name);
		expect(created).toMatchObject({
			names: [{ givenName: "River", familyName: "" }],
			biographies: [{ value: "Lunch" }],
		});
		for (const value of Object.values(markers))
			expect(JSON.stringify(created)).not.toContain(value);
		expect(control.google.contacts.get(name)).toEqual(old);
		await edit(a, "Tuesday lunch");
		expect(await send()).toMatchObject({ updated: 1 });
		expect(control.google.contacts.get(fresh.resource_name)?.biographies).toMatchObject([
			{ value: "Tuesday lunch" },
		]);
		expect(control.google.contacts.get(name)).toEqual(old);
		await expectErased(b);
	},
);

it("refuses a stale new preview after the stopped link moved to a keeper", async () => {
	const { ctx, control } = fixture();
	const { a, name } = await reset();
	const input = { personId: a, resourceName: name };
	const start = control.requests.length;
	const { outcome } = await sendAgainGoogle(ctx, { ...input, preview: true });
	const keeper = await add();
	await merge(keeper, a);
	await expect(sendAgainGoogle(ctx, { ...input, expected: outcome })).rejects.toMatchObject({
		code: "conflict",
	});
	await stopped(keeper);
	expect(control.requests).toHaveLength(start);
});

async function heldSend(path: string, work: () => Promise<void>, status?: number) {
	const { ctx, control } = fixture();
	const job = await queueSend(ctx);
	await ctx.db.updateTable("job").set({ max_attempts: 1 }).where("id", "=", job.id).execute();
	if (path === update) control.enqueue({});
	control.enqueue({}, {}, { hold: "request", ...(status ? { status } : {}) });
	const sending = googleWorker(ctx).idle();
	try {
		await duringHold(path, work);
	} finally {
		await sending;
	}
	expect(control.requests.findLast((r) => r.path === path)?.responseStatus).toBe(status ?? 200);
}
it.each([update, create])("stops a late %s after its contributor disappears", async (path) => {
	const { a, b } = await pair(path === create);
	await heldSend(path, async () => {
		fixture().advance(46000);
		await undo(b);
		await erase(b);
	});
	expect(await saved(a)).toEqual({ linkId: expect.any(String), reset: true, contributors: [] });
	await stopped(a);
	await expectErased(b);
});
it.each(["lost response", "restart before confirmation"])(
	"leaves the applied Google write alone after %s and deletion",
	async (mode) => {
		const { control, runtime } = fixture();
		const { a, b } = await pair();
		const name = (await link(a)).resource_name;
		const spy = vi.spyOn(writes, "confirmUpdates");
		if (mode === "lost response") {
			control.google.loseNextUpdate = "500";
			control.enqueue({}, {}, {}, { retryAfterSeconds: 0 }, { status: 403 });
		} else spy.mockRejectedValueOnce(new Error("interrupted confirmation"));
		try {
			expect(await send()).toMatchObject({ failed: 1 });
		} finally {
			spy.mockRestore();
		}
		expect(JSON.stringify(control.google.contacts.get(name))).toContain(markers.nickname);
		await runtime.reopen();
		await undo(b);
		await erase(b);
		await stopped(a);
		expect(await send()).toMatchObject({ skipped: 1 });
		expect(JSON.stringify(control.google.contacts.get(name))).toContain(markers.nickname);
		await expectErased(b);
	},
);
it("keeps only the enlarged list for the refused member of a mixed batch", async () => {
	const { control } = fixture();
	const a = await add(),
		c = await add();
	await send();
	const b = await source(),
		d = await add(person({ latin: "Other" }, { nickname: "Bee" }));
	await merge(a, b);
	await merge(c, d);
	const before = await link(a);
	const sending = heldSend(update, async () => {
		control.google.edit(before.resource_name, { biographies: [{ value: "New remote note" }] });
		control.enqueue({ hold: "retry" });
	});
	try {
		await held(control, "retry");
		expect(control.requests.at(-1)?.path).toMatch(/:batchGet$/);
		expect(await link(a)).toEqual({
			...before,
			baseline_json: JSON.stringify({
				...JSON.parse(before.baseline_json),
				contributors: [a, b].sort(),
			}),
		});
	} finally {
		control.release("retry");
		await sending;
	}
	expect((await saved(c)).nicknames.mine).toEqual([{ value: "Bee" }]);
	expect(JSON.stringify(control.google.contacts.get(before.resource_name))).not.toContain(
		markers.nickname,
	);
});
it.each([false, true])(
	"sends separate copies after undo during a staged update (inherited %s)",
	async (inherited) => {
		const a = await add(person({ latin: "River" }));
		await send();
		const name = (await link(a)).resource_name;
		const b = await source();
		const keeper = inherited ? b : a;
		const merged = inherited ? a : b;
		await merge(keeper, merged);
		await heldSend(update, async () => {
			expect((await saved(keeper)).contributors).toEqual([a, b].sort());
			await expect(undo(merged)).rejects.toMatchObject({ code: "busy" });
			fixture().advance(46000);
			await undo(merged);
			expect((await link(a)).resource_name).toBe(name);
		});
		expect(await send()).toMatchObject({ updated: 1, created: 1, conflicts: 0 });
		const { google } = fixture().control;
		expect(JSON.stringify(google.contacts.get(name))).not.toContain(markers.nickname);
		expect(JSON.stringify(google.contacts.get((await link(b)).resource_name))).toContain(
			markers.nickname,
		);
		expect(await saved(a)).not.toHaveProperty("mergedSend");
	},
);
it("keeps both links intact through undo during a refused update", async () => {
	const { a, b } = await pair();
	const second = await add();
	await send();
	await edit(a, "Afternoon");
	const before = await link(a),
		other = await link(second);
	await heldSend(
		update,
		async () => {
			fixture().advance(46000);
			await undo(b);
		},
		403,
	);
	expect((await link(a)).etag).toBe(before.etag);
	expect((await saved(a)).contributors).toEqual([a, b].sort());
	expect(await link(second)).toEqual(other);
	await erase(b);
	await stopped(a);
});
it("records an unchanged late reply against the exact stamped text", async () => {
	const { ctx, control } = fixture();
	const id = await add(
		person(
			{ local: "王大明", latin: "David Wang" },
			{ identities: [identity({ latin: "North" }, [{ local: "主任", latin: "Director" }])] },
		),
	);
	await send();
	const name = (await link(id)).resource_name;
	await ctx.db.updateTable("organization").set({ name_latin: "South" }).execute();
	control.google.edit(name, { organizations: [{ name: "North", title: "VP" }] });
	await send();
	const [q] = await open(id);
	expect.assert(q);
	const { hash, etag } = reviewPayload(q, "google_conflict");
	await answerGoogle(ctx, q, { action: "google_conflict", decision: "keep_google", hash, etag });
	const extra = await add(person({ latin: "New contributor" }));
	await merge(id, extra);
	await writeSetting(ctx.db, ctx.now().toISOString(), "preferences", {
		...(await readSetting(ctx.db, "preferences")),
		language: "en",
	});
	await heldSend(update, async () => {
		expect((await saved(id)).contributors).toEqual([id, extra].sort());
		await ctx.db.deleteFrom("auth_secret").where("key", "=", "google_busy").execute();
	});
	expect((await saved(id)).organizations).toMatchObject({ language: "en", keptPastJob: true });
});
it.each([true, false])(
	"closes newer keeper previews even for an unrelated edit and rebuilds them (conflict %s)",
	async (conflict) => {
		const { ctx, control } = fixture();
		const id = await add();
		await send();
		const extra = await add(person({ latin: "Extra" }));
		await merge(id, extra);
		if (conflict) await edit(id, "Local edit");
		control.google.edit(
			(await link(id)).resource_name,
			conflict ? { biographies: [{ value: "Remote edit" }] } : { nicknames: [{ value: "Fern" }] },
		);
		await receive();
		const [row] = await open(id);
		expect.assert(row);
		expect(row.kind).toBe(conflict ? "google_conflict" : "google_update");
		expect((await readSetting(ctx.db, "googleRun")).syncToken).toBeTruthy();
		await undo(extra);
		expect(await open(id)).toEqual([]);
		const run = await readSetting(ctx.db, "googleRun");
		expect(run.syncToken).toBeUndefined();
		expect(run.syncParams).toBeUndefined();
		await receive();
		expect(await open(id)).toMatchObject([{ kind: row.kind }]);
	},
);

it("moves the stopped row to an unlinked keeper and back without a question", async () => {
	const { a, b } = await reset();
	const before = await link(a);
	const keeper = await add();
	await merge(keeper, a);
	expect(await link(keeper)).toEqual({ ...before, person_id: keeper });
	expect(await send()).toMatchObject({ skipped: 1 });
	expect(await open(keeper)).toEqual([]);
	expect(await open(a)).toEqual([]);
	await undo(a);
	expect(await link(a)).toEqual(before);
	await stopped(a);
	await expectErased(b);
});
it("round trips a stopped reset link through an installation backup", async () => {
	const { a } = await reset();
	const { ctx, runtime } = fixture();
	const path = join(runtime.dataDir, "reset.zip");
	await writeInstallationBackup(ctx, createWriteStream(path));
	const copy = await createTestRuntime();
	try {
		await restoreInstallationBackup(copy.ctx, path);
		expect(await copy.ctx.db.selectFrom("google_link").selectAll().execute()).toEqual([
			await link(a),
		]);
		expect(await copy.ctx.db.selectFrom("review_item").selectAll().execute()).toEqual([]);
	} finally {
		await copy.dispose();
	}
});
it("forgets a stopped reset link on Start over", async () => {
	await reset();
	const { client, ctx, control, connect } = fixture();
	const linkEmail = control.google.email;
	await client.request("/api/google/disconnect", { method: "POST" });
	control.google.email = "other@example.com";
	await connect();
	await startOverGoogle(ctx, { linkEmail, email: control.google.email });
	expect(await ctx.db.selectFrom("google_link").selectAll().execute()).toEqual([]);
	expect(
		(await questions()).filter((q) => q.kind.startsWith("google_") && q.status === "open"),
	).toEqual([]);
});

it("retains an archived reset name on a full receive without opening a question", async () => {
	const { ctx, control } = fixture();
	const { a, name } = await reset();
	await archivePerson(ctx, a, "owner");
	control.google.rename(name);
	await receive();
	expect((await link(a)).resource_name).toBe(name);
	expect(await open(a)).toEqual([]);
	await restorePerson(ctx, a, "owner");
	await stopped(a);
});

it("keeps the stopped link when an unrelated import is merged into its person", async () => {
	const { ctx, control, client } = fixture();
	const { a, b } = await reset();
	const before = await link(a);
	control.google.edit("people/extra", {
		names: [{ familyName: "River" }],
		biographies: [{ value: "Extra note" }],
	});
	const preview = await queueGoogleImport(ctx, null);
	await finish(preview);
	const apply = await queueGoogleImport(ctx, {
		previewId: preview.id,
		decisions: [{ action: "merge", position: 1, personId: a }],
	});
	await finish(apply);
	const reply = await client.request(`/api/google/import/jobs/${apply.id}`);
	expect(await reply.json()).toMatchObject({
		report: { notices: [{ position: 1, reason: "person_stopped" }] },
	});
	expect(await link(a)).toEqual(before);
	await expectErased(b);
});

it("keeps a reset extra out of deletion review through a later merge, receive and undo", async () => {
	const { control } = fixture();
	const { a, b, name } = await reset();
	const remote = structuredClone(control.google.contacts.get(name));
	const keeper = await add();
	await send();
	const original = await link(a);
	await merge(keeper, a);
	const start = control.requests.length;
	await send();
	expect(await open(keeper)).toEqual([]);
	await receive();
	await send();
	expect(await open(keeper)).toEqual([]);
	expect(await link(a)).toEqual(original);
	await expectErased(b);
	await undo(a);
	await stopped(a);
	await expectErased(b);
	expect(control.requests.slice(start).filter((r) => r.method === "DELETE")).toEqual([]);
	expect(control.google.contacts.get(name)).toEqual(remote);
});
it("does not send a stopped link to the look-beyond lookup on another person's rename", async () => {
	const { control } = fixture();
	const { name } = await reset();
	const other = await add();
	await send();
	const renamed = control.google.rename((await link(other)).resource_name);
	const start = control.requests.length;
	await send();
	expect((await link(other)).resource_name).toBe(renamed);
	expect(control.requests.slice(start).filter((r) => r.path.endsWith(":batchGet"))).toHaveLength(1);
	expect(control.google.contacts.has(name)).toBe(true);
});
it("keeps a disappeared reset contact stopped", async () => {
	const { a, name } = await reset();
	fixture().control.google.deleteContact(name);
	expect(await receive()).toMatchObject({ deleted: 0 });
	await stopped(a);
});
it.each(["google_update", "google_conflict"] as const)(
	"retires a competing %s with reason reset even when its own list is independent",
	async (kind) => {
		const { control, advance, ctx } = fixture();
		const a = await add();
		await send();
		if (kind === "google_conflict") await edit(a, "", "Mine");
		control.google.edit((await link(a)).resource_name, { nicknames: [{ value: "Google" }] });
		await receive();
		const [preview] = await open(a);
		expect.assert(preview);
		expect(preview.kind).toBe(kind);
		const keeper = await add(person({ latin: "Guest" }));
		await merge(keeper, a);
		await edit(keeper, "Edited");
		// Revert the Google edit so the pending local write can start.
		control.google.edit((await link(keeper)).resource_name, { nicknames: [] });
		// A refused write expands the inherited link's list without changing its agreement.
		control.enqueue({}, {}, {}, { hold: "request", status: 403 });
		const pending = send();
		try {
			await duringHold(update, async () => {
				expect((await saved(keeper)).contributors).toEqual([a, keeper].sort());
				advance(46000);
				await undo(a);
			});
		} finally {
			await pending;
		}
		const restored = await getReviewRow(ctx.db, preview.id);
		expect(restored.status).toBe("open");
		expect(JSON.parse(restored.payload_json).contributors).toEqual([a]);
		await erase(keeper);
		expect(await getReviewRow(ctx.db, preview.id)).toMatchObject({
			status: "dismissed",
			resolution_json: '{"reason":"reset"}',
		});
		await stopped(a);
	},
);
async function extraQuestion(keeper: string, extra: string) {
	const [row] = await open(keeper);
	expect.assert(row);
	expect(row.kind).toBe("google_merged");
	expect(reviewPayload(row, "google_merged").mergedId).toBe(extra);
	return row;
}

async function keeperWithExtra() {
	const { a, b } = await pair();
	await send();
	await undo(b);
	const extra = await add(person({ latin: "North" }));
	await send();
	await merge(a, extra);
	await send();
	const question = await extraQuestion(a, extra);
	expect(question.payload_json).not.toContain(b);
	return { a, b, extra, question };
}

it("keeps a separate extra's independent question when the keeper stops", async () => {
	const { a, b, question } = await keeperWithExtra();
	await erase(b);
	expect((await link(a)).deleted_in_google).toBe(1);
	expect(await open(a)).toEqual([question]);
});
it("restores an independent extra question on undo to a stopped keeper", async () => {
	const { ctx } = fixture();
	const { a, b, question } = await keeperWithExtra();
	const outer = await add();
	await merge(outer, a);
	await erase(b);
	expect(await getReviewRow(ctx.db, question.id)).toMatchObject({
		status: "dismissed",
		resolution_json: JSON.stringify({ keptId: outer }),
	});
	await undo(a);
	expect(await open(a)).toMatchObject([{ id: question.id, kind: "google_merged" }]);
	expect((await link(a)).deleted_in_google).toBe(1);
});
it("keeps an extra question open when reset is only the keeper's nickname", async () => {
	const a = await add(person({ latin: "River" }, { nickname: "reset" }));
	const extra = await add();
	await send();
	expect((await link(a)).baseline_json).toContain('"reset"');
	await merge(a, extra);
	await send();
	const row = await extraQuestion(a, extra);
	fixture().control.google.edit((await link(a)).resource_name, {
		biographies: [{ value: "Lunch" }],
	});
	await receive();
	const before = await open(a);
	expect(before).toEqual([row, expect.objectContaining({ kind: "google_update" })]);
	await send();
	expect(await open(a)).toEqual(before);
	await erase(await add());
	expect(await open(a)).toEqual(before);
});

it("returns one inherited link without an identity after an unrelated deletion", async () => {
	const { db } = fixture().ctx;
	const original = await add();
	await send();
	const { resource_name } = await link(original);
	const keeper = await add();
	const { mergeId } = await merge(keeper, original);
	const log = await db
		.selectFrom("change_log")
		.select(["id", "after_json"])
		.where("group_id", "=", mergeId)
		.where("entity_type", "=", "merge")
		.executeTakeFirstOrThrow();
	expect.assert(log.after_json);
	const record = JSON.parse(log.after_json);
	// An unreleased build stored both copies without an identity or contributor list (design 4.6).
	const legacy = await saved(keeper);
	delete legacy.linkId;
	delete legacy.contributors;
	const baseline_json = JSON.stringify(legacy);
	record.googleLinkBeforeMerge.baseline_json = baseline_json;
	await db
		.updateTable("change_log")
		.set({ after_json: JSON.stringify(record) })
		.where("id", "=", log.id)
		.execute();
	await db
		.updateTable("google_link")
		.set({ baseline_json })
		.where("person_id", "=", keeper)
		.execute();
	await erase(await add());
	await undo(original);
	expect(
		await db.selectFrom("google_link").select(["person_id", "resource_name"]).execute(),
	).toEqual([{ person_id: original, resource_name }]);
});

it("preserves a link and preview when the deleted ID occurs only in independent notes", async () => {
	const b = await add();
	const a = await add(person({ latin: "Nora" }, { note: `Reference ${b}` }));
	await send();
	const name = (await link(a)).resource_name;
	fixture().control.google.edit(name, { biographies: [{ value: `New reference ${b}` }] });
	await receive();
	const before = await link(a);
	const [row] = await open(a);
	expect.assert(row);
	expect(before.baseline_json).toContain(b);
	expect(row.payload_json).toContain(b);
	await deleteOverHttp(b);
	expect(await link(a)).toEqual(before);
	expect(await open(a)).toEqual([row]);
});

it("leaves a stopped reset link unchanged through another deletion", async () => {
	const { a } = await reset();
	const before = await link(a);
	await erase(await add());
	expect(await link(a)).toEqual(before);
	await stopped(a);
});
it("erases a dismissed preview that names the deleted keeper only in its resolution", async () => {
	const { ctx, control } = fixture();
	const m = await add();
	await send();
	control.google.edit((await link(m)).resource_name, { nicknames: [{ value: "New" }] });
	await receive();
	const [preview] = await open(m);
	expect.assert(preview);
	const keeper = await add(person({ latin: "Keeper" }));
	await merge(keeper, m);
	await edit(keeper, "New note");
	control.google.edit((await link(keeper)).resource_name, { nicknames: [] });
	expect(await send()).toMatchObject({ updated: 1 });
	await undo(m);
	const row = await getReviewRow(ctx.db, preview.id);
	expect(row).toMatchObject({
		person_id: m,
		status: "dismissed",
		resolution_json: JSON.stringify({ keptId: keeper }),
	});
	expect(JSON.parse(row.payload_json).contributors).toEqual([m]);
	expect(row.payload_json).not.toContain(keeper);
	await erase(keeper);
	expect((await questions()).some((q) => q.id === row.id)).toBe(false);
});

it("leaves all old memberships in Google and creates only local groups", async () => {
	const { google } = fixture().control;
	const a = await add(wangDaming());
	const b = await source();
	await merge(a, b);
	await send();
	const name = (await link(a)).resource_name;
	const memberships = google.contacts.get(name)?.memberships;
	expect.assert(Array.isArray(memberships) && memberships.length > 1);
	await undo(b);
	await erase(b);
	const custom = google.addGroup("Independent");
	const old = google.addGroup("Obsolete", [{ key: "myNetworkTag", value: "retired" }]);
	const membership = (contactGroupResourceName: string) => ({
		contactGroupMembership: { contactGroupResourceName },
	});
	const kept = [membership(custom.resourceName), membership("contactGroups/starred")];
	google.edit(name, { memberships: [membership(old.resourceName), ...kept] });
	await sendAgainGoogle(fixture().ctx, { personId: a });
	expect(await send()).toMatchObject({ created: 1 });
	expect(google.contacts.get(name)?.memberships).toEqual([membership(old.resourceName), ...kept]);
	expect(google.contacts.get((await link(a)).resource_name)?.memberships).toEqual(memberships);
	expect(await receive()).toMatchObject({ changed: 0 });
	expect(await send()).toMatchObject({ unchanged: 1, updated: 0 });
	expect(await open(a)).toEqual([]);
});

async function dismissed(mergeId: string) {
	const row = await fixture()
		.ctx.db.selectFrom("change_log")
		.select("after_json")
		.where("group_id", "=", mergeId)
		.where("entity_type", "=", "merge")
		.executeTakeFirstOrThrow();
	return JSON.parse(row.after_json ?? "{}").dismissedGoogleReviews;
}

it("removes a dismissed Google question from the merge record when its contributor is erased", async () => {
	const { control } = fixture();
	const { a, b } = await pair();
	await send();
	await undo(b);
	const name = (await link(a)).resource_name;
	control.google.edit(name, { nicknames: [{ value: "New" }] });
	await receive();
	const [question] = await open(a);
	expect.assert(question);
	const keeper = await add();
	const { mergeId } = await merge(keeper, a);
	expect(await dismissed(mergeId)).toMatchObject([{ id: question.id }]);
	control.google.edit(name, { nicknames: [{ value: "Newest" }] });
	await receive();
	expect((await open(keeper)).some((q) => JSON.parse(q.payload_json).received)).toBe(true);
	await erase(b);
	expect(await dismissed(mergeId)).toEqual([]);
});

async function restoreResetAlias() {
	const { ctx, control } = fixture();
	const { a, b } = await pair();
	await send();
	await undo(b);
	const name = (await link(a)).resource_name;
	const keeper = await add(person({ latin: "Willow" }));
	await merge(keeper, a);
	control.google.deleteContact(name);
	await send();
	const [missing] = await open(keeper);
	expect.assert(missing);
	await answerGoogle(ctx, missing, {
		action: "google_deleted",
		decision: "recreate",
		resourceName: name,
	});
	await send();
	control.google.rename((await link(keeper)).resource_name, name);
	await send();
	expect((await link(keeper)).resource_name).toBe(name);
	await deleteOverHttp(b);
	await undo(a);
	return { a, keeper, name };
}

it("restores a stopped shared alias without asking about it", async () => {
	const { a, name } = await restoreResetAlias();
	expect((await link(a)).resource_name).toMatch(/^shared:/);
	expect(await saved(a)).toMatchObject({ sharedReservation: name });
	await stopped(a);
});
it("retains a stopped reset extra when the send confirms an uncertain Google deletion", async () => {
	const { ctx, control } = fixture();
	const { a, b } = await pair();
	await send();
	await undo(b);
	const keeper = await add(person({ latin: "Juniper" }));
	await send();
	await merge(keeper, a);
	await send();
	const question = await extraQuestion(keeper, a);
	const { hash, linkedResourceName } = reviewPayload(question, "google_merged");
	// The first DELETE takes effect but returns an error. The retry finds no contact,
	// and the follow-up lookup fails, leaving the deletion for the next send.
	control.enqueue(
		{},
		{},
		{},
		{ hold: "request", status: 500, retryAfterSeconds: 0 },
		{},
		{ status: 403 },
	);
	const pending = expect(
		answerGoogle(ctx, question, { action: "google_merged", decision: "delete", hash }),
	).rejects.toMatchObject({ details: { status: 403 } });
	await duringHold(`/v1/${linkedResourceName}:deleteContact`, async () => {
		expect(control.google.deleteContact(linkedResourceName)).toBe(true);
	});
	await pending;
	expect(
		control.requests.filter((r) => r.method === "DELETE").map((r) => r.responseStatus),
	).toEqual([500, 404]);
	await deleteOverHttp(b);
	expect(await saved(a)).toMatchObject({ reset: true });
	expect((await link(a)).deleted_in_google).toBe(1);
	await send();
	expect(
		await ctx.db
			.selectFrom("change_log")
			.select("entity_id")
			.where("action", "=", "google_contact_deleted")
			.execute(),
	).toEqual([{ entity_id: a }]);
	expect((await link(a)).deleted_in_google).toBe(1);
});

async function requests(work: () => Promise<unknown>) {
	const { control } = fixture();
	const start = control.requests.length;
	await work();
	return control.requests.slice(start).map(({ method, path }) => `${method} ${path}`);
}

it("matches main's requests for a send with a merged pair, both reads and import preview", async () => {
	const { ctx } = fixture();
	const keeper = await add(person({ latin: "Violet" }));
	const extra = await add(person({ latin: "Indigo" }, { nickname: "Iris" }));
	await add(person({ latin: "Lilac" }));
	await add(person({ latin: "Rose" }));
	await send();
	await mergePeople(ctx, keeper, extra, "owner");
	// Recorded from the same flows on main at 90d51f5, including authentication.
	expect(await requests(send)).toEqual([
		"POST /token",
		"GET /v1/contactGroups",
		"GET /v1/people:batchGet",
		"POST /v1/people:batchUpdateContacts",
	]);
	const listing = ["POST /token", "GET /v1/people/me/connections", "GET /v1/contactGroups"];
	expect(await requests(receive)).toEqual(listing);
	expect((await readSetting(ctx.db, "googleRun")).syncToken).toBeTruthy();
	expect(await requests(receive)).toEqual(listing);
	expect(await requests(async () => finish(await queueGoogleImport(ctx, null)))).toEqual(listing);
});

it.each(["resume", "create"] as const)("matches main's ordinary Send again %s", async (outcome) => {
	const { ctx, control } = fixture();
	const personId = await add(person({ latin: "Lilac" }));
	await send();
	const resourceName = (await link(personId)).resource_name;
	control.google.deleteContact(resourceName);
	await receive();
	const [row] = await questions();
	expect.assert(row);
	await answerGoogle(ctx, row, { action: "google_deleted", decision: "stop", resourceName });
	const before = await link(personId);
	expect(before.deleted_in_google).toBe(1);
	if (outcome === "resume") control.google.edit(resourceName, { names: [{ familyName: "Lilac" }] });
	const input = { personId, resourceName };
	const result = { personId, outcome };
	expect(
		await requests(async () =>
			expect(await sendAgainGoogle(ctx, { ...input, preview: true })).toEqual(result),
		),
	).toEqual(["POST /token", "GET /v1/people:batchGet"]);
	expect(await link(personId)).toEqual(before);
	expect(
		await requests(async () =>
			expect(await sendAgainGoogle(ctx, { ...input, expected: outcome })).toEqual(result),
		),
	).toEqual(["POST /token", "GET /v1/people:batchGet"]);
	expect(await ctx.db.selectFrom("google_link").selectAll().execute()).toEqual(
		outcome === "resume" ? [{ ...before, deleted_in_google: 0 }] : [],
	);
	expect((await questions()).filter((row) => row.status === "open")).toEqual([]);
});

it("matches the stopped-link round trip with unsplit names, including each open preview", async () => {
	const { ctx, control } = fixture();
	const a = await add(person({ latin: "River" }));
	const b = await add(person({ latin: "Pine" }, { nickname: "Oriole" }));
	const ids = new Map<string, string>();
	const states: string[] = [];
	const trace: { calls: string[]; state: number }[] = [];
	async function step(work: () => Promise<unknown>) {
		const calls = await requests(work);
		const links = await ctx.db.selectFrom("google_link").selectAll().orderBy("person_id").execute();
		const reviews = (await questions())
			.filter((q) => q.status === "open")
			.map(({ kind, person_id, payload_json }) => {
				const payload = JSON.parse(payload_json);
				if (kind === "google_merged") {
					expect(payload.hash).toBe(mergedHash(a, payload));
					payload.hash = "verified";
				}
				return { kind, person_id, payload };
			});
		const state = JSON.stringify({
			links: links.map((row) => ({ ...row, baseline_json: JSON.parse(row.baseline_json) })),
			reviews,
		})
			.replace(/[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}/g, (id) => {
				if (!ids.has(id)) ids.set(id, `id${ids.size}`);
				return ids.get(id) as string;
			})
			.replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, "time");
		if (!states.includes(state)) states.push(state);
		trace.push({ calls, state: states.indexOf(state) });
	}
	await step(send);
	const resourceName = (await link(a)).resource_name;
	await step(() => merge(a, b));
	await step(send);
	await step(() => undo(b));
	const original = structuredClone(control.google.contacts.get(resourceName));
	await step(() => deleteOverHttp(b));
	await step(send);
	await step(receive);
	expect((await readSetting(ctx.db, "googleRun")).syncToken).toBeTruthy();
	await step(receive);
	await step(async () => finish(await queueGoogleImport(ctx, null)));
	const input = { personId: a, resourceName };
	await step(() => sendAgainGoogle(ctx, { ...input, preview: true }));
	await step(() => sendAgainGoogle(ctx, { ...input, expected: "new" }));
	await step(send);
	expect(control.google.contacts.get(resourceName)).toEqual(original);
	const expected = JSON.parse(readFileSync("test/fixtures/google/reset-unsplit.json", "utf8"));
	expect({ trace, states: states.map((s) => JSON.parse(s)) }).toEqual(expected);
});

it("leaves the protected Google copy from a main backup untouched through Send again", async () => {
	const { ctx, control, connect } = fixture();
	await restoreInstallationBackup(ctx, "test/fixtures/backups/google-0011.zip");
	await connect();
	const before = await ctx.db.selectFrom("google_link").selectAll().executeTakeFirstOrThrow();
	const { person_id: personId, resource_name: resourceName } = before;
	await stopped(personId);
	const prior = await questions();
	const fields = {
		names: [{ familyName: "Lark" }],
		nicknames: [{ value: "IndigoLoon" }],
		biographies: [{ value: "Feather ferry meadow", contentType: "TEXT_PLAIN" }],
	};
	const first = structuredClone(control.google.edit(resourceName, fields));
	expect(await requests(send)).toEqual([]);
	expect(await receive()).toMatchObject({ changed: 0, unlinked: 0 });
	expect((await readSetting(ctx.db, "googleRun")).syncToken).toBeTruthy();
	expect(control.google.contacts.get(resourceName)).toEqual(first.person);
	// Force a real incremental result for the reserved name.
	const edited = structuredClone(
		control.google.edit(resourceName, { ...fields, nicknames: [{ value: "AzureLoon" }] }),
	);
	expect(await receive()).toMatchObject({ changed: 0 });
	await finish(await queueGoogleImport(ctx, null));
	expect(await ctx.db.selectFrom("google_import").selectAll().execute()).toEqual([]);
	expect(await questions()).toEqual(prior);
	expect(await link(personId)).toEqual(before);
	const input = { personId, resourceName };
	expect(
		await requests(async () => {
			expect(await sendAgainGoogle(ctx, { ...input, preview: true })).toEqual({
				personId,
				outcome: "new",
			});
			await sendAgainGoogle(ctx, { ...input, expected: "new" });
		}),
	).toEqual([]);
	expect(await requests(send)).toEqual([
		"POST /token",
		"GET /v1/contactGroups",
		"POST /v1/people:batchCreateContacts",
	]);
	expect(control.google.contacts.get(resourceName)).toEqual(edited.person);
	const fresh = await link(personId);
	expect(fresh.resource_name).not.toBe(resourceName);
	expect(
		JSON.stringify([fresh, control.google.contacts.get(fresh.resource_name), await questions()]),
	).not.toMatch(/IndigoLoon|AzureLoon|Feather ferry meadow/);
});

it("restores main's protected saved copy as stopped when undo reinserts it", async () => {
	const { ctx, connect } = fixture();
	await restoreInstallationBackup(ctx, "test/fixtures/backups/google-saved-0011.zip");
	await connect();
	const [copy] = await copies();
	expect.assert(copy);
	const keeper = await ctx.db.selectFrom("google_link").selectAll().executeTakeFirstOrThrow();
	await stopped(keeper.person_id);
	expect(copy).toEqual({ ...keeper, person_id: copy.person_id });
	expect(await sendAgainGoogle(ctx, { personId: keeper.person_id })).toMatchObject({
		outcome: "new",
	});
	expect(await ctx.db.selectFrom("google_link").selectAll().execute()).toEqual([]);
	await undo(copy.person_id);
	expect(await link(copy.person_id)).toEqual(copy);
	await stopped(copy.person_id);
});
