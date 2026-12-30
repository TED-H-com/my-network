import { createWriteStream } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { draft, relationship } from "../../../test/helpers/drafts.ts";
import { googleLeaseFixture } from "../../../test/helpers/google-lease.ts";
import { renderTestCard } from "../../../test/helpers/images.ts";
import { contact, identity, person, wangDaming } from "../../../test/helpers/people.ts";
import { createTestRuntime } from "../../../test/helpers/runtime.ts";
import { held } from "../../../tools/mock-upstream/testkit.ts";
import { editFromDetail } from "../../shared/edit.ts";
import { newId } from "../../shared/ids.ts";
import { reviewListSchema } from "../../shared/review-answer.ts";
import { GOOGLE_REVIEW_KINDS } from "../../shared/vocab.ts";
import { createApiToken } from "../auth/tokens.ts";
import { writeTransaction } from "../db/util.ts";
import { restoreInstallationBackup, writeInstallationBackup } from "../domain/backup.ts";
import { createCard } from "../domain/cards.ts";
import { confirmCard, detachCard } from "../domain/confirm.ts";
import { archivePerson, restorePerson } from "../domain/lifecycle.ts";
import { mergePeople, undoMergePeople } from "../domain/merge.ts";
import { getPerson, savePerson } from "../domain/people.ts";
import { getReviewRow, reviewPayload } from "../domain/review.ts";
import { answerReviewItem } from "../domain/review-actions.ts";
import { readSetting, writeSetting } from "../domain/settings.ts";
import { googleStatus, googleWorker, queueGoogleImport, queueSend } from "./jobs.ts";
import { linkIdentity } from "./mapping.ts";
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
async function replacement(id: string) {
	const rows = await open(id);
	expect(rows).toMatchObject([
		{
			kind: "google_replace",
			subject_key: `google_replace:${id}`,
			payload_json: JSON.stringify({ resourceName: (await link(id)).resource_name }),
		},
	]);
	const [row] = rows;
	expect.assert(row);
	return row;
}
async function answer(id: string, decision: "replace" | "stop" = "replace") {
	const row = await replacement(id);
	return answerReviewItem(
		fixture().ctx,
		row.id,
		{ action: "google_replace", decision, ...reviewPayload(row, "google_replace") },
		"owner",
	);
}

async function copies() {
	const rows = await fixture().ctx.db.selectFrom("change_log").select("after_json").execute();
	return rows.flatMap((row) => JSON.parse(row.after_json ?? "null")?.googleLinkBeforeMerge ?? []);
}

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
		if (row.kind !== "google_deleted" && row.kind !== "google_replace")
			expect(JSON.parse(row.payload_json).contributors).toBeInstanceOf(Array);
	const all = JSON.stringify([links, reviews]);
	for (const value of [...ids, ...Object.values(markers)]) expect(all).not.toContain(value);
}
async function deleteOverHttp(id: string) {
	const { client, control } = fixture();
	const count = control.requests.length;
	const result = await client.request(`/api/people/${id}`, { method: "DELETE", body: "{}" });
	expect(result.status).toBe(204);
	expect(await result.text()).toBe("");
	expect(control.requests).toHaveLength(count);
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
	await erase(b);
	expect(await link(a)).toEqual({
		...before,
		last_error: "",
		baseline_json: JSON.stringify({
			linkId: JSON.parse(before.baseline_json).linkId,
			reset: true,
			contributors: [],
		}),
	});
	await replacement(a);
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
it("resets exactly the contributed link at deletion without contacting Google", async () => {
	const { a, b } = await reset();
	const question = await replacement(a);
	await archivePerson(fixture().ctx, a, "owner");
	expect(await getReviewRow(fixture().ctx.db, question.id)).toMatchObject({
		status: "dismissed",
		resolution_json: '{"reason":"archived"}',
	});
	expect(await open(a)).toEqual([]);
	await restorePerson(fixture().ctx, a, "owner");
	await replacement(a);
	await expectErased(b);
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
	await replacement(a);
});
it("clears errors on saved copies and derives the question again on handback", async () => {
	const { ctx } = fixture();
	const { a, b } = await pair();
	await send();
	await undo(b);
	await writeTransaction(ctx.db, (tx) =>
		tx
			.updateTable("google_link")
			.set({ last_error: "conflict" })
			.where("person_id", "=", a)
			.execute(),
	);
	const keeper = await add();
	await merge(keeper, a);
	const before = await link(keeper);
	expect((await copies())[0].last_error).toBe("conflict");
	await erase(b);
	const [copy] = await copies();
	expect(copy).toEqual({
		...before,
		person_id: a,
		last_error: "",
		baseline_json: JSON.stringify({
			linkId: JSON.parse(before.baseline_json).linkId,
			reset: true,
			contributors: [],
		}),
	});
	await replacement(keeper);
	await undo(a);
	expect(await open(keeper)).toEqual([]);
	await replacement(a);
	await expectErased(b);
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
	await replacement(a);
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
	expect(await questions()).toMatchObject([{ kind: "google_replace" }]);
	const run = await readSetting(ctx.db, "googleRun");
	expect(run.syncToken).toBeUndefined();
	expect(run.syncParams).toBeUndefined();
});

it.each([false, true])(
	"follows a sole rename without comparing, sending or offering it for import (incremental %s)",
	async (incremental) => {
		const { control, ctx } = fixture();
		const { a, b, name } = await reset();
		if (incremental) await receive();
		const renamed = control.google.rename(name);
		control.google.edit(renamed, { nicknames: [{ value: markers.nickname }] });
		expect(await receive()).toMatchObject({ changed: 0, deleted: 0 });
		expect((await link(a)).resource_name).toBe(renamed);
		await replacement(a);
		expect(await googleStatus(ctx, true)).toMatchObject({ stopped: 0, stoppedContacts: [] });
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
it("replaces every managed field once and keeps only unmanaged memberships from Google", async () => {
	const { ctx, control } = fixture();
	const { a, b, name } = await reset();
	const extra = { contactGroupMembership: { contactGroupResourceName: "contactGroups/starred" } };
	control.google.edit(name, { biographies: [{ value: "Only in Google" }], memberships: [extra] });
	const start = control.requests.length;
	control.enqueue({}, {}, {}, { hold: "request" });
	const pending = answer(a);
	const body = await duringHold(update, async () => control.requests.at(-1)?.body);
	const result = await pending;
	expect(await getReviewRow(ctx.db, result.item.id)).toMatchObject({
		status: "resolved",
		resolution_json: '{"decision":"replace"}',
	});
	const updates = control.requests.slice(start).filter((r) => r.path === update);
	expect(updates).toHaveLength(1);
	expect(body).toMatchObject({
		updateMask:
			"names,nicknames,organizations,emailAddresses,phoneNumbers,addresses,urls,biographies,memberships",
		contacts: {
			[name]: {
				names: [{ familyName: "River" }],
				nicknames: [],
				organizations: [],
				emailAddresses: [],
				phoneNumbers: [],
				addresses: [],
				urls: [],
				biographies: [{ value: "Lunch", contentType: "TEXT_PLAIN" }],
				memberships: [
					{ contactGroupMembership: { contactGroupResourceName: "contactGroups/myContacts" } },
					extra,
				],
			},
		},
	});
	const baseline = await saved(a);
	expect(baseline).not.toHaveProperty("reset");
	expect(baseline.contributors).toEqual([a]);
	expect(JSON.stringify([await link(a), await questions()])).not.toContain("Only in Google");
	await expectErased(b);
	// The fresh baseline is complete: the next send reads the contact and has nothing to write or ask.
	const next = control.requests.length;
	expect(await send()).toMatchObject({ unchanged: 1, updated: 0 });
	const later = control.requests.slice(next);
	expect(later.some((r) => r.path.endsWith(":batchGet"))).toBe(true);
	expect(later.filter((r) => r.path === update)).toEqual([]);
	expect(await open(a)).toEqual([]);
	expect((await getPerson(ctx.db, a)).note).toBe("Lunch");
});

it("sends a local edit immediately after Replace", async () => {
	const { a, name } = await reset();
	await answer(a);
	await edit(a, "Tuesday lunch");
	expect(await send()).toMatchObject({ updated: 1 });
	expect(fixture().control.google.contacts.get(name)?.biographies).toMatchObject([
		{ value: "Tuesday lunch" },
	]);
});
it.each(["missing", "shared", "alias"])(
	"hands a %s replacement to the deletion question",
	async (kind) => {
		const { ctx, control } = fixture();
		const { a, b, name } = await reset();
		const other = await add();
		await send();
		const peer = (await link(other)).resource_name;
		if (kind === "missing") control.google.deleteContact(name);
		if (kind === "shared") control.google.fold(name, peer);
		if (kind === "alias") {
			const alias = `shared:${newId()}:${peer}`;
			await writeTransaction(ctx.db, (tx) =>
				tx
					.updateTable("google_link")
					.set({ resource_name: alias })
					.where("person_id", "=", a)
					.execute(),
			);
			await receive();
		}
		const start = control.requests.length;
		expect((await answer(a)).item.status).toBe("dismissed");
		expect(control.requests.slice(start).some((r) => r.path === update)).toBe(false);
		const [question] = await open(a);
		expect.assert(question);
		expect(question.kind).toBe("google_deleted");
		const payload = reviewPayload(question, "google_deleted");
		if (kind !== "missing")
			expect(payload.mergedWith).toEqual({ personId: other, resourceName: peer });
		await receive();
		expect(await open(a)).toEqual([question]);
		if (kind === "missing") {
			control.google.edit(name, { names: [{ familyName: "Returned" }] });
			await expect(
				answerGoogle(ctx, question, { action: "google_deleted", decision: "stop", ...payload }),
			).rejects.toMatchObject({ code: "conflict" });
			await replacement(a);
		} else {
			await answerGoogle(ctx, question, { action: "google_deleted", decision: "stop", ...payload });
			expect((await link(a)).deleted_in_google).toBe(1);
		}
		await expectErased(b);
	},
);
it.each(["refusal", "lost reply", "lost lease"] as const)(
	"leaves Replace open after %s and accepts another attempt",
	async (mode) => {
		const { control, advance, ctx } = fixture();
		const { a, b } = await reset();
		const start = control.requests.length;
		const initial = await link(a);
		const question = await replacement(a);
		control.enqueue({}, {}, {});
		if (mode === "lost reply") {
			control.google.loseNextUpdate = "500";
			control.enqueue({ retryAfterSeconds: 0 });
		} else if (mode === "refusal") control.enqueue({ status: 403 });
		else control.enqueue({ hold: "request" });
		// A lost reply is sent again like any other write; Google refuses the second copy by its etag.
		const codes = { refusal: "upstream_failed", "lost reply": "conflict", "lost lease": "busy" };
		const rejected = expect(answer(a)).rejects.toMatchObject({ code: codes[mode] });
		if (mode === "lost lease")
			await duringHold(update, async () => {
				advance(46000);
				await ctx.db.deleteFrom("auth_secret").where("key", "=", "google_busy").execute();
			});
		await rejected;
		expect(control.requests.slice(start).filter((r) => r.path === update)).toHaveLength(
			mode === "lost reply" ? 2 : 1,
		);
		expect(await link(a)).toEqual(initial);
		expect(await replacement(a)).toEqual(question);
		await answer(a);
		expect(await saved(a)).not.toHaveProperty("reset");
		await expectErased(b);
	},
);
it.each([false, true])(
	"stops without reading Google; Send again resumes into Review, or starts anew once Google's copy is gone (%s)",
	async (missing) => {
		const { control, ctx } = fixture();
		const { a, b, name } = await reset();
		const before = await link(a);
		const count = control.requests.length;
		const { item } = await answer(a, "stop");
		expect(await getReviewRow(ctx.db, item.id)).toMatchObject({
			status: "resolved",
			resolution_json: '{"decision":"stop"}',
		});
		expect(control.requests.length).toBe(count);
		expect(await link(a)).toEqual({ ...before, deleted_in_google: 1 });
		expect(await googleStatus(ctx)).toMatchObject({ stopped: 1 });
		if (missing) control.google.deleteContact(name);
		else {
			const stopped = await link(a);
			const request = (expected?: string) =>
				fixture().client.request("/api/google/send-again", {
					method: "POST",
					body: JSON.stringify({ personId: a, resourceName: name, preview: true, expected }),
				});
			expect(await (await request()).json()).toEqual({ personId: a, outcome: "ask" });
			expect((await request("resume")).status).toBe(409);
			expect(await link(a)).toEqual(stopped);
			expect(await open(a)).toEqual([]);
		}
		const outcome = await sendAgainGoogle(ctx, { personId: a });
		if (missing) {
			// Nothing of the old contact is left on either side, so the next send creates a new one.
			expect(outcome).toEqual({ personId: a, outcome: "create" });
			expect(await ctx.db.selectFrom("google_link").selectAll().execute()).toEqual([]);
			expect(await open(a)).toEqual([]);
			expect(await send()).toMatchObject({ created: 1 });
			expect(await saved(a)).toMatchObject({ contributors: [a] });
			expect(await saved(a)).not.toHaveProperty("reset");
		} else {
			expect(outcome).toEqual({ personId: a, outcome: "ask" });
			expect(await link(a)).toEqual(before);
			await replacement(a);
			await answer(a);
		}
		expect(await open(a)).toEqual([]);
		await expectErased(b);
	},
);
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
it.each([update, create])("pauses a late %s after its contributor disappears", async (path) => {
	const { a, b } = await pair(path === create);
	await heldSend(path, async () => {
		fixture().advance(46000);
		await undo(b);
		await erase(b);
	});
	expect(await saved(a)).toEqual({ linkId: expect.any(String), reset: true, contributors: [] });
	await replacement(a);
	await expectErased(b);
});
it.each(["lost response", "restart before confirmation"])(
	"repairs an applied write after %s only on Replace",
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
		await replacement(a);
		await answer(a);
		for (const value of Object.values(markers))
			expect(JSON.stringify(control.google.contacts.get(name))).not.toContain(value);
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
	await replacement(a);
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
it("moves a reset question to an inheriting keeper and back on undo", async () => {
	const { a, b } = await reset();
	const { ctx } = fixture();
	const original = await replacement(a);
	const keeper = await add();
	const { mergeId } = await merge(keeper, a);
	expect(await getReviewRow(ctx.db, original.id)).toMatchObject({
		status: "dismissed",
		resolution_json: JSON.stringify({ keptId: keeper }),
	});
	expect(await dismissed(mergeId)).toMatchObject([
		{ id: original.id, kind: "google_replace", fingerprint: null },
	]);
	expect((await saved(keeper)).reset).toBe(true);
	const inherited = await replacement(keeper);
	expect(await open(a)).toEqual([]);
	expect(await undo(a)).toMatchObject({ keptId: keeper });
	expect(await getReviewRow(ctx.db, inherited.id)).toMatchObject({
		status: "dismissed",
		resolution_json: JSON.stringify({ mergedId: a }),
	});
	expect(await open(keeper)).toEqual([]);
	expect((await replacement(a)).id).toBe(original.id);
	await expectErased(b);
});
it("round trips a reset link and question through an installation backup", async () => {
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
		expect(await copy.ctx.db.selectFrom("review_item").selectAll().execute()).toEqual([
			await replacement(a),
		]);
	} finally {
		await copy.dispose();
	}
});
it("lists only the name for the owner and validates Replace answers over HTTP", async () => {
	const { ctx, client } = fixture();
	const { a, name } = await reset();
	const row = await replacement(a);
	const list = async (headers = {}) =>
		reviewListSchema.parse(
			await (await client.request("/api/review?kind=google_replace", { headers })).json(),
		);
	expect((await list()).items.map((q) => q.payload)).toEqual([{ resourceName: name }]);
	const { token } = await createApiToken(ctx.db, ctx.now().toISOString(), {
		name: "Review",
		scope: "write",
	});
	const headers = { Authorization: `Bearer ${token}` };
	expect((await list(headers)).items).toEqual([]);
	const post = async (body: unknown, headers = {}) =>
		(
			await client.request(`/api/review/${row.id}/answer`, {
				headers,
				method: "POST",
				body: JSON.stringify(body),
			})
		).status;
	const valid = { action: "google_replace", decision: "replace", resourceName: name };
	expect(await post(valid, headers)).toBe(403);
	expect(await post({ ...valid, decision: "later" })).toBe(400);
	expect(await post({ ...valid, resourceName: undefined })).toBe(400);
	expect(await post({ ...valid, resourceName: "people/stale" })).toBe(409);
	expect(await post({ action: "dismiss" })).toBe(400);
	expect(await post(valid)).toBe(200);
	expect(await open(a)).toEqual([]);
});
it.each(["send", "receive"])(
	"repairs missing and orphaned replacement questions at %s startup",
	async (job) => {
		const { ctx } = fixture();
		const { a } = await reset();
		await ctx.db
			.updateTable("review_item")
			.set({ status: "dismissed" })
			.where("kind", "=", "google_replace")
			.execute();
		const other = await add();
		const row = (await questions())[0];
		expect.assert(row);
		const id = newId();
		await ctx.db
			.insertInto("review_item")
			.values({
				...row,
				id,
				person_id: other,
				subject_key: `google_replace:${other}`,
				status: "open",
			})
			.execute();
		await (job === "send" ? send() : receive());
		await replacement(a);
		expect(await open(other)).toEqual([]);
	},
);
it("closes a replacement when Start over forgets the link", async () => {
	const { a } = await reset();
	const { client, ctx, control, connect } = fixture();
	const question = await replacement(a);
	const linkEmail = control.google.email;
	await client.request("/api/google/disconnect", { method: "POST" });
	control.google.email = "other@example.com";
	await connect();
	await startOverGoogle(ctx, { linkEmail, email: control.google.email });
	expect(await getReviewRow(ctx.db, question.id)).toMatchObject({
		status: "dismissed",
		resolution_json: '{"decision":"start_over"}',
	});
	expect(
		(await questions()).filter((q) => q.kind.startsWith("google_") && q.status === "open"),
	).toEqual([]);
});

it("follows an archived reset name on a full receive without opening a question", async () => {
	const { ctx, control } = fixture();
	const { a, name } = await reset();
	await archivePerson(ctx, a, "owner");
	const renamed = control.google.rename(name);
	await receive();
	expect((await link(a)).resource_name).toBe(renamed);
	expect(await open(a)).toEqual([]);
	await restorePerson(ctx, a, "owner");
	await replacement(a);
});

it("keeps the paused link when an unrelated import is merged into its person", async () => {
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

it("keeps a reset extra out of stale Keep answers and cleans its old preview at startup", async () => {
	const { ctx, control } = fixture();
	const keeper = await add(),
		extra = await add();
	await send();
	await merge(keeper, extra);
	await send();
	const [row] = await open(keeper);
	expect.assert(row);
	const { hash } = reviewPayload(row, "google_merged");
	const before = await saved(extra);
	await writeTransaction(ctx.db, (tx) =>
		tx
			.updateTable("google_link")
			.set({
				baseline_json: JSON.stringify({ linkId: before.linkId, reset: true, contributors: [] }),
			})
			.where("person_id", "=", extra)
			.execute(),
	);
	const start = control.requests.length;
	await expect(
		answerGoogle(ctx, row, { action: "google_merged", hash, decision: "keep" }),
	).rejects.toMatchObject({ code: "conflict" });
	expect(control.requests).toHaveLength(start);
	await send();
	expect(await open(keeper)).toEqual([]);
	expect((await link(extra)).keep_after_merge).toBe(0);
});
it("does not send a paused link to the look-beyond lookup on another person's rename", async () => {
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
it("asks about a disappeared reset contact only on Replace", async () => {
	const { a, name } = await reset();
	fixture().control.google.deleteContact(name);
	expect(await receive()).toMatchObject({ deleted: 0 });
	await replacement(a);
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
		await replacement(a);
	},
);
it("refuses an obsolete replacement against a fresh ordinary baseline", async () => {
	const { ctx, control } = fixture();
	const { a } = await reset();
	const row = await replacement(a);
	await answer(a);
	await ctx.db
		.updateTable("review_item")
		.set({ status: "open", resolution_json: null, resolved_at: null })
		.where("id", "=", row.id)
		.execute();
	const start = control.requests.length;
	await expect(answer(a)).rejects.toMatchObject({ code: "conflict" });
	expect(control.requests).toHaveLength(start);
});
it("rolls back Replace when the exact reset row changes before confirmation", async () => {
	const { ctx, control } = fixture();
	const { a } = await reset();
	const initial = await saved(a);
	control.enqueue({}, {}, {}, { hold: "request" });
	const pending = expect(answer(a)).rejects.toMatchObject({ code: "conflict" });
	const updated = { ...initial, sharedReservation: "people/moved" };
	await duringHold(update, async () => {
		await writeTransaction(ctx.db, (tx) =>
			tx
				.updateTable("google_link")
				.set({ baseline_json: JSON.stringify(updated) })
				.where("person_id", "=", a)
				.execute(),
		);
	});
	await pending;
	expect(await saved(a)).toEqual(updated);
	await replacement(a);
});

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

it.each([false, true])(
	"withdraws the extra question on keeper reset and asks again after Replace (stop first %s)",
	async (stop) => {
		const { ctx, client } = fixture();
		const { a, b, extra, question } = await keeperWithExtra();
		await erase(b);
		expect(await getReviewRow(ctx.db, question.id)).toMatchObject({
			status: "dismissed",
			resolution_json: '{"reason":"reset"}',
		});
		await replacement(a);
		if (stop) {
			await answer(a, "stop");
			expect(await open(a)).toEqual([]);
			expect(await sendAgainGoogle(ctx, { personId: a })).toMatchObject({ outcome: "ask" });
		}
		await answer(a);
		await send();
		const reopened = await extraQuestion(a, extra);
		const { hash } = reviewPayload(reopened, "google_merged");
		const response = await client.request(`/api/review/${reopened.id}/answer`, {
			method: "POST",
			body: JSON.stringify({ action: "google_merged", decision: "keep", hash }),
		});
		expect(response.status).toBe(200);
	},
);

it("closes an extra question restored by undo to a reset keeper in the same transaction", async () => {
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
	expect(await getReviewRow(ctx.db, question.id)).toMatchObject({
		person_id: a,
		status: "dismissed",
		resolution_json: '{"reason":"reset"}',
	});
	await replacement(a);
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

it.each(["archive", "merge away"])(
	"withdraws Replace before dispatch after %s during label lookup",
	async (change) => {
		const { ctx, control, client } = fixture();
		const { a, name } = await reset();
		const keeper = await add();
		const row = await replacement(a);
		const biographies = [{ value: "Remote only" }];
		control.google.edit(name, { biographies });
		const start = control.requests.length;
		control.enqueue({}, {}, { hold: "request" });
		const pending = client.request(`/api/review/${row.id}/answer`, {
			method: "POST",
			body: JSON.stringify({ action: "google_replace", decision: "replace", resourceName: name }),
		});
		await duringHold("/v1/contactGroups", async () => {
			if (change === "archive") await archivePerson(ctx, a, "owner");
			else await merge(keeper, a);
			expect(await open(a)).toEqual([]);
		});
		expect((await pending).status).toBe(409);
		expect(control.requests.slice(start).filter((r) => r.path === update)).toEqual([]);
		expect(control.google.contacts.get(name)?.biographies).toMatchObject(biographies);
		expect((await saved(change === "archive" ? a : keeper)).reset).toBe(true);
	},
);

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

it("keeps both open and answered Replace questions through an unrelated deletion", async () => {
	const { a } = await reset();
	const { a: c } = await reset();
	const openRow = await replacement(a);
	const { item } = await answer(c, "stop");
	await erase(await add());
	expect(await replacement(a)).toEqual(openRow);
	expect(await getReviewRow(fixture().ctx.db, item.id)).toMatchObject({
		status: "resolved",
		resolution_json: '{"decision":"stop"}',
	});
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

it("keeps independent groups and drops obsolete managed memberships without an echo", async () => {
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
	await answer(a);
	expect(google.contacts.get(name)?.memberships).toEqual([...memberships, ...kept]);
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

it("preserves the original link identity through reset and Replace", async () => {
	const { a, linkId } = await reset();
	expect(linkId).toBeTruthy();
	await answer(a);
	expect(linkIdentity((await link(a)).baseline_json)).toBe(linkId);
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

it("asks about the shared contact immediately when undo restores a reset alias", async () => {
	const { a, keeper, name } = await restoreResetAlias();
	const alias = await link(a);
	expect(alias.resource_name).toMatch(/^shared:/);
	expect(alias.deleted_in_google).toBe(0);
	expect(await saved(a)).toMatchObject({ reset: true, sharedReservation: name });
	const rows = await open(a);
	expect(rows).toMatchObject([{ kind: "google_deleted" }]);
	const [row] = rows;
	expect.assert(row);
	expect(reviewPayload(row, "google_deleted")).toEqual({
		resourceName: alias.resource_name,
		mergedWith: { personId: keeper, resourceName: name },
	});
});

it("moves the link and its reservation on Replace and sends the next edit to the renamed contact", async () => {
	const { control } = fixture();
	const { a: alias, keeper, name } = await restoreResetAlias();
	const contributor = await add(person({ latin: "Clover" }, { note: "Monday" }));
	await merge(keeper, contributor);
	await send();
	await undo(contributor);
	await deleteOverHttp(contributor);
	await replacement(keeper);
	expect((await saved(alias)).sharedReservation).toBe(name);
	const renamed = control.google.rename(name);
	expect((await answer(keeper)).item.status).toBe("resolved");
	expect((await link(keeper)).resource_name).toBe(renamed);
	expect((await saved(alias)).sharedReservation).toBe(renamed);
	await edit(keeper, "Friday");
	control.enqueue({}, {}, {}, { hold: "request" });
	const sending = send();
	const body = await duringHold(update, async () => control.requests.at(-1)?.body);
	expect(await sending).toMatchObject({ updated: 1 });
	expect(body).toMatchObject({ contacts: { [renamed]: { biographies: [{ value: "Friday" }] } } });
});

it("restores the same missing-contact question on undo of a reset link", async () => {
	const { a, name } = await reset();
	fixture().control.google.deleteContact(name);
	await answer(a);
	const [question] = await open(a);
	expect.assert(question);
	expect(question.kind).toBe("google_deleted");
	await merge(await add(), a);
	expect(await open(a)).toEqual([]);
	await undo(a);
	expect(await open(a)).toEqual([question]);
});

it("keeps Replace open when Google refuses the old name during an update", async () => {
	const { control, client } = fixture();
	const { a, name } = await reset();
	const row = await replacement(a);
	const before = await link(a);
	control.enqueue({}, {}, {}, { hold: "request" });
	const pending = client.request(`/api/review/${row.id}/answer`, {
		method: "POST",
		body: JSON.stringify({ action: "google_replace", decision: "replace", resourceName: name }),
	});
	const renamed = await duringHold(update, async () => control.google.rename(name));
	const response = await pending;
	expect(response.status).toBe(502);
	expect(await response.json()).toMatchObject({
		error: { code: "upstream_failed", details: { status: 404, upstreamCode: "NOT_FOUND" } },
	});
	expect(await link(a)).toEqual(before);
	expect(await replacement(a)).toEqual(row);
	await answer(a);
	expect((await link(a)).resource_name).toBe(renamed);
});

it("rejects the earlier Replace answer after detaching the shared owner's only card", async () => {
	const { ctx, control, client } = fixture();
	const { a, name } = await reset();
	const row = await replacement(a);
	const card = await createCard(ctx, { front: await renderTestCard() });
	const peer = await confirmCard(
		ctx,
		card.id,
		{
			draft: draft({ latin: "Willow" }, []),
			personId: null,
			baseUpdatedAt: null,
			isSelf: false,
			relationship: relationship(),
			faceIds: [],
		},
		"owner",
	);
	await send();
	const shared = (await link(peer.personId)).resource_name;
	control.google.fold(name, shared);
	await answer(a);
	expect(await open(a)).toMatchObject([{ kind: "google_deleted" }]);
	expect(await detachCard(ctx, card.id, { removeAdded: true }, "owner")).toMatchObject({
		personRemoved: true,
	});
	const alias = await link(a);
	expect(alias.resource_name).toMatch(/^shared:/);
	expect(await saved(a)).toMatchObject({ reset: true, sharedReservation: shared });
	const start = control.requests.length;
	const response = await client.request(`/api/review/${row.id}/answer`, {
		method: "POST",
		body: JSON.stringify({ action: "google_replace", decision: "replace", resourceName: name }),
	});
	expect(response.status).toBe(409);
	expect(control.requests).toHaveLength(start);
});

it("removes a reset extra when the send confirms an uncertain Google deletion", async () => {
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
	expect((await link(a)).deleted_in_google).toBe(0);
	await send();
	expect(
		await ctx.db
			.selectFrom("change_log")
			.select("entity_id")
			.where("action", "=", "google_contact_deleted")
			.execute(),
	).toEqual([{ entity_id: a }]);
	expect(
		await ctx.db.selectFrom("google_link").select("person_id").where("person_id", "=", a).execute(),
	).toEqual([]);
});
