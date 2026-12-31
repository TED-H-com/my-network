import { expect, it, vi } from "vitest";
import { googleLeaseFixture } from "../../../test/helpers/google-lease.ts";
import { identity, person } from "../../../test/helpers/people.ts";
import { editUpstreamResponse } from "../../../test/helpers/upstream-response.ts";
import { bilingual } from "../../shared/bilingual.ts";
import { reviewSubject } from "../../shared/review.ts";
import { mergePeople, undoMergePeople } from "../domain/merge.ts";
import { getPerson } from "../domain/people.ts";
import { reviewPayload } from "../domain/review.ts";
import { answerReviewItem } from "../domain/review-actions.ts";
import { sendAgainGoogle } from "./sync.ts";
import * as updates from "./update-writes.ts";

const { fixture, add, send, receive, link, questions, conflict } = googleLeaseFixture();
const updatePath = "/v1/people:batchUpdateContacts";
const may = () =>
	add(
		person(
			{ latin: "May Lin" },
			{ givenName: bilingual("", "May"), familyName: bilingual("", "Lin") },
		),
	);
const open = async () => (await questions()).filter((q) => q.status === "open");
const nickname = { nicknames: [{ value: "Starling" }] };
const writes = () => fixture().control.requests.filter((r) => r.path === updatePath);

async function ask(id: string, created = 0) {
	const before = await link(id);
	const count = writes().length;
	fixture().advance(1000);
	expect(await send()).toMatchObject({
		created,
		unchanged: 0,
		updated: 0,
		skipped: 0,
		failed: 0,
		conflicts: 1,
	});
	expect(writes()).toHaveLength(count);
	expect(await link(id)).toEqual(before);
	const rows = await open();
	expect(rows).toMatchObject([
		{ person_id: id, kind: "google_update", subject_key: reviewSubject.googleUpdate(id) },
	]);
	const [row] = rows;
	expect.assert(row);
	const payload = reviewPayload(row, "google_update");
	const { hash, etag, resourceName } = payload;
	expect(resourceName).toBe(before.resource_name);
	expect(etag).toBe(fixture().control.google.contacts.get(resourceName)?.etag);
	expect(etag).not.toBe(before.etag);
	const choose = async (decision: "keep_mine" | "take_google") => {
		await answerReviewItem(
			fixture().ctx,
			row.id,
			{ action: "google_update", decision, hash, etag },
			"owner",
		);
		const saved = await link(id);
		expect(saved.etag).toBe(fixture().control.google.contacts.get(resourceName)?.etag);
		expect(saved.etag).not.toBe(before.etag);
		expect(saved.last_error).toBe("");
		expect(await open()).toEqual([]);
	};
	return { payload, choose, id: row.id };
}

it.each(["undo", "take_google"] as const)(
	"asks the keeper about a nickname missed by incremental receive before %s",
	async (decision) => {
		const { ctx, control } = fixture();
		const source = await may();
		await send();
		const name = (await link(source)).resource_name;
		control.google.edit(name, nickname);
		expect(await receive()).toMatchObject({ changed: 1 });
		const [original] = await open();
		expect.assert(original);
		expect(original).toMatchObject({ person_id: source, kind: "google_update" });
		expect((await link(source)).last_error).toBe("conflict");
		expect(await send()).toMatchObject({ skipped: 1, unchanged: 0, conflicts: 0 });
		expect(await open()).toEqual([original]);
		const keeper = await may();
		await mergePeople(ctx, keeper, source, "owner");
		expect(await questions()).toMatchObject([
			{ id: original.id, status: "dismissed", resolution_json: JSON.stringify({ keptId: keeper }) },
		]);
		expect(await receive()).toMatchObject({ changed: 0 });
		const { payload, choose } = await ask(keeper);
		expect(payload.google.nickname?.added).toEqual(nickname.nicknames);
		if (decision === "undo") {
			await undoMergePeople(ctx, source, "owner");
			expect(await open()).toMatchObject([{ id: original.id, person_id: source }]);
		} else {
			await choose(decision);
			expect((await getPerson(ctx.db, keeper)).nickname).toBe("Starling");
			expect(writes()).toHaveLength(0);
		}
	},
);

async function unconfirmedMerge() {
	const { ctx, control, runtime } = fixture();
	const source = await may();
	await send();
	const name = (await link(source)).resource_name;
	const original = control.google.contacts.get(name);
	const keeper = await add(
		person(
			{ latin: "John Wu" },
			{
				givenName: bilingual("", "John"),
				familyName: bilingual("", "Wu"),
				nickname: "CobaltKingfisher",
				note: "Orchid delivery",
			},
		),
	);
	await mergePeople(ctx, keeper, source, "owner");
	const spy = vi
		.spyOn(updates, "confirmUpdates")
		.mockRejectedValueOnce(new Error("stop before confirmation"));
	try {
		expect(await send()).toMatchObject({ failed: 1 });
	} finally {
		spy.mockRestore();
	}
	expect(writes().map((r) => r.responseStatus)).toEqual([200]);
	const john = {
		names: [{ givenName: "John", familyName: "Wu" }],
		nicknames: [{ value: "CobaltKingfisher" }],
		biographies: [{ value: "Orchid delivery" }],
	};
	expect(control.google.contacts.get(name)).toMatchObject(john);
	await runtime.reopen();
	await undoMergePeople(fixture().ctx, source, "owner");
	expect(await link(source)).toMatchObject({ resource_name: name, last_error: "internal" });
	return { source, keeper, name, original, john, control };
}

it("asks May about John's unconfirmed write after restart and undo", async () => {
	const { source, keeper, name, original, john, control } = await unconfirmedMerge();
	const { payload, choose } = await ask(source, 1);
	expect(payload.mine.name?.entries).toEqual([{ givenName: "May", familyName: "Lin" }]);
	expect(payload.google.name?.entries).toEqual(john.names);
	expect(payload.google.nickname?.added).toEqual(john.nicknames);
	expect(control.google.contacts.get(name)).toMatchObject(john);
	await choose("keep_mine");
	expect(control.google.contacts.get(name)).toMatchObject({
		names: original?.names,
		nicknames: [],
		biographies: [],
	});
	const separate = (await link(keeper)).resource_name;
	expect(separate).not.toBe(name);
	expect(control.google.contacts.get(separate)).toMatchObject(john);
	expect(await send()).toMatchObject({ unchanged: 2, created: 0, conflicts: 0 });
});

it("reopens a resolved update on Send again without advancing a clean link", async () => {
	const { ctx, control } = fixture();
	const id = await may();
	await send();
	const name = (await link(id)).resource_name;
	control.google.edit(name, nickname);
	const first = await ask(id);
	await first.choose("keep_mine");
	const saved = await link(id);
	const google = control.google;
	const previous = google.contacts.get(name);
	google.deleteContact(name);
	expect(await send()).toMatchObject({ conflicts: 1 });
	const [deleted] = await open();
	expect.assert(deleted);
	await answerReviewItem(
		ctx,
		deleted.id,
		{ action: "google_deleted", decision: "stop", resourceName: name },
		"owner",
	);
	google.edit(name, { ...previous, ...nickname });
	expect(
		await sendAgainGoogle(ctx, { personId: id, resourceName: name, expected: "resume" }),
	).toMatchObject({ outcome: "resume" });
	expect(await link(id)).toEqual(saved);
	expect((await ask(id)).id).toBe(first.id);
});

it("keeps ordinary request counts for create, unchanged, full and incremental reads", async () => {
	const { control } = fixture();
	await may();
	const listing = ["POST /token", "GET /v1/people/me/connections", "GET /v1/contactGroups"];
	const start = ["POST /token", "GET /v1/contactGroups"];
	for (const [action, result, expected] of [
		[send, { created: 1 }, [...start, "POST /v1/people:batchCreateContacts"]],
		[send, { unchanged: 1 }, [...start, "GET /v1/people:batchGet"]],
		[receive, { changed: 0 }, listing],
		[receive, { changed: 0 }, listing],
	] as const) {
		const index = control.requests.length;
		expect(await action()).toMatchObject({ ...result, failed: 0 });
		expect(control.requests.slice(index).map((r) => `${r.method} ${r.path}`)).toEqual(expected);
	}
	expect(await open()).toEqual([]);
});

it.each(["before answer", "during verification", "ordinary retry"])(
	"asks about a new Google field %s",
	async (stage) => {
		const { ctx, control, url } = fixture();
		const id = await may();
		await send();
		const name = (await link(id)).resource_name;
		await ctx.db.updateTable("person").set({ note: "Local edit" }).execute();
		if (stage !== "ordinary retry") {
			control.google.edit(name, { biographies: [{ value: "Other note" }] });
			expect(await send()).toMatchObject({ conflicts: 1, updated: 0 });
		}
		const before = await link(id);
		if (stage === "before answer") control.google.edit(name, nickname);
		else
			ctx.config.googleTestOrigin = await editUpstreamResponse(url, (body) => {
				if (body.updateResult) {
					body.updateResult = {};
					control.google.edit(name, nickname);
				}
			});
		if (stage === "ordinary retry")
			expect(await send()).toMatchObject({ conflicts: 1, updated: 0, unchanged: 0 });
		else {
			const { row, answer } = await conflict();
			await expect(
				answerReviewItem(ctx, row.id, { ...answer, decision: "send_mine" }, "owner"),
			).rejects.toMatchObject({ code: "conflict" });
		}
		expect(writes()).toHaveLength(stage === "before answer" ? 0 : 1);
		expect(await link(id)).toEqual(before);
		const { row } = await conflict();
		expect(reviewPayload(row, "google_conflict").received?.after.nickname?.added).toEqual(
			nickname.nicknames,
		);
	},
);

it("replaces an obsolete deletion question when the contact returns with a nickname", async () => {
	const {
		control: { google },
	} = fixture();
	const id = await may();
	await send();
	const name = (await link(id)).resource_name;
	const previous = google.contacts.get(name);
	google.deleteContact(name);
	expect(await send()).toMatchObject({ conflicts: 1 });
	expect(await open()).toMatchObject([{ kind: "google_deleted" }]);
	google.edit(name, { ...previous, ...nickname });
	await ask(id);
});

it("preserves Decide later when a rename uncovers another Google edit", async () => {
	const {
		ctx,
		control: { google },
	} = fixture();
	const id = await may();
	await send();
	const name = (await link(id)).resource_name;
	await ctx.db.updateTable("person").set({ note: "Mine" }).execute();
	google.edit(name, { biographies: [{ value: "Theirs" }] });
	expect(await send()).toMatchObject({ conflicts: 1 });
	const { row, answer } = await conflict();
	expect(reviewPayload(row, "google_conflict").take).toBeDefined();
	await answerReviewItem(ctx, row.id, { ...answer, decision: "later" }, "owner");
	const before = await link(id);
	const renamed = google.rename(name);
	google.edit(renamed, nickname);
	expect(await send()).toMatchObject({ skipped: 1, updated: 0, unchanged: 0, conflicts: 0 });
	expect(await link(id)).toEqual({ ...before, resource_name: renamed });
	const refreshed = (await conflict()).row;
	expect(refreshed).toMatchObject({ id: row.id, subject_key: reviewSubject.googleConflict(id) });
	expect(reviewPayload(refreshed, "google_conflict")).toMatchObject({
		deferred: true,
		resourceName: renamed,
		received: { after: { nickname: { added: nickname.nicknames } } },
	});
});

it("checks other entries in the answered field when verifying Send mine", async () => {
	const { ctx, control, url } = fixture();
	const id = await add(
		person(
			{ latin: "May Lin" },
			{ identities: [identity({ latin: "Orchid Studio" }, [{ latin: "Director" }])] },
		),
	);
	await send();
	const name = (await link(id)).resource_name;
	await ctx.db.updateTable("identity_title").set({ title_latin: "Chair" }).execute();
	control.google.edit(name, { organizations: [{ name: "Orchid Studio", title: "VP" }] });
	expect(await send()).toMatchObject({ conflicts: 1 });
	const before = await link(id);
	const { row, answer } = await conflict();
	const extra = { name: "Marigold Workshop" };
	ctx.config.googleTestOrigin = await editUpstreamResponse(url, (body) => {
		if (body.updateResult) {
			body.updateResult = {};
			control.google.edit(name, {
				organizations: [{ name: "Orchid Studio", title: "Chair", department: "" }, extra],
			});
		}
	});
	await expect(
		answerReviewItem(ctx, row.id, { ...answer, decision: "send_mine" }, "owner"),
	).rejects.toMatchObject({ code: "conflict" });
	expect(await link(id)).toEqual(before);
	expect(
		reviewPayload((await conflict()).row, "google_conflict").received?.after.organization?.added,
	).toEqual([extra]);
});

it("stops retrying a local edit when verification returns the same etag", async () => {
	const { ctx, control } = fixture();
	const id = await may();
	await send();
	await ctx.db.updateTable("person").set({ note: "Local edit" }).execute();
	const name = (await link(id)).resource_name;
	// Both reads see the stale version. The emulator rejects its etag on the write.
	const stale = {
		value: {
			responses: [{ requestedResourceName: name, person: control.google.contacts.get(name) }],
		},
	};
	control.google.edit(name, {});
	control.enqueue({}, {}, stale, {}, stale);
	expect(await send()).toMatchObject({ failed: 1, updated: 0, unchanged: 0 });
	expect(writes()).toHaveLength(1);
	expect(await send()).toMatchObject({ updated: 1, conflicts: 0, failed: 0 });
});

it("sends May's version after she also changes the note locally", async () => {
	const { source, name, control, john } = await unconfirmedMerge();
	const { ctx } = fixture();
	await ctx.db
		.updateTable("person")
		.set({ note: "May's field notes" })
		.where("id", "=", source)
		.execute();
	const before = await link(source);
	expect(await send()).toMatchObject({ created: 1, updated: 0, unchanged: 0, conflicts: 1 });
	expect(await link(source)).toEqual(before);
	expect(writes()).toHaveLength(1);
	const { row, answer } = await conflict();
	expect(row.person_id).toBe(source);
	const preview = reviewPayload(row, "google_conflict");
	expect(preview.received?.after.name?.entries).toEqual(john.names);
	expect(preview.received?.after.nickname?.added).toEqual(john.nicknames);
	expect(preview.mine.notes).toBe("May's field notes");
	await answerReviewItem(ctx, row.id, { ...answer, decision: "send_mine" }, "owner");
	expect(control.google.contacts.get(name)).toMatchObject({
		names: [{ givenName: "May", familyName: "Lin" }],
		nicknames: [],
		biographies: [{ value: "May's field notes" }],
	});
	expect((await link(source)).etag).toBe(control.google.contacts.get(name)?.etag);
	expect((await link(source)).etag).not.toBe(before.etag);
	expect(await open()).toEqual([]);
});

it("asks even if an earlier send advanced the etag without agreeing to a nickname", async () => {
	const { ctx, control } = fixture();
	const id = await may();
	await send();
	const name = (await link(id)).resource_name;
	const { person: remote } = control.google.edit(name, nickname);
	await ctx.db
		.updateTable("google_link")
		.set({ etag: remote.etag })
		.where("person_id", "=", id)
		.execute();
	const before = await link(id);
	expect(await send()).toMatchObject({ conflicts: 1, unchanged: 0, updated: 0 });
	expect(await link(id)).toEqual(before);
	const [row] = await open();
	expect.assert(row);
	expect(reviewPayload(row, "google_update").google.nickname?.added).toEqual(nickname.nicknames);
});
