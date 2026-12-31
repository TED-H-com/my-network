import { expect, it, vi } from "vitest";
import { googleFixture } from "../../../test/helpers/google.ts";
import { contact, identity, person } from "../../../test/helpers/people.ts";
import { held } from "../../../tools/mock-upstream/testkit.ts";
import { editFromDetail, personEditSchema } from "../../shared/edit.ts";
import { localDate } from "../../shared/ids.ts";
import { archivePerson } from "../domain/lifecycle.ts";
import {
	googleDeleteKey,
	mergePeople,
	pendingDeleteKey,
	undoMergePeople,
} from "../domain/merge.ts";
import { getPerson, savePerson } from "../domain/people.ts";
import { getReviewRow, reviewPayload } from "../domain/review.ts";
import { answerReviewItem } from "../domain/review-actions.ts";
import { readSetting, writeSetting } from "../domain/settings.ts";
import { createTag } from "../domain/tags.ts";
import { getJob } from "../jobs/queue.ts";
import { mask } from "./fields.ts";
import {
	cancelSend,
	dailySend,
	googleStatus,
	googleWorker,
	queueReceive,
	queueSend,
} from "./jobs.ts";
import * as linkActions from "./links.ts";
import { linkIdentity } from "./mapping.ts";
import { runReceive } from "./receive.ts";
import { exclusiveGoogle, startOverGoogle } from "./sync.ts";

const fixture = googleFixture({ restoreMocks: true });
const phone = { type: "workMobile", value: "+886912345678,123" };
const path = "/v1/people/me/connections";
const state = () => readSetting(fixture().ctx.db, "googleRun");
const links = () => fixture().ctx.db.selectFrom("google_link").selectAll().execute();
const open = () =>
	fixture().ctx.db.selectFrom("review_item").selectAll().where("status", "=", "open").execute();
async function send() {
	const { ctx } = fixture();
	await queueSend(ctx);
	await googleWorker(ctx).idle();
	return (await googleStatus(ctx)).last;
}
async function receive() {
	const { ctx } = fixture();
	const { id } = await queueReceive(ctx);
	await googleWorker(ctx).idle();
	const job = await getJob(ctx.db, id);
	expect(job.status, job.lastError).toBe("done");
	const result = (await googleStatus(ctx)).lastReceive;
	expect(result?.jobId).toBe(id);
	return result;
}
async function setup(edit = person({ latin: "Taylor" })) {
	const { ctx, connect, control } = fixture();
	const api = await connect();
	const first = await savePerson(ctx, null, { edit, baseUpdatedAt: null }, "owner");
	expect(await send()).toMatchObject({ created: 1 });
	const [link] = await links();
	if (!link) throw new Error("Expected link");
	const resource = link.resource_name;
	const google = control.google;
	const patch = (fields: Record<string, unknown>) => google.edit(resource, fields);
	const detail = () => getPerson(ctx.db, first.id);
	return { ...fixture(), api, first, link, resource, google, patch, detail };
}
async function question() {
	const [row] = await open();
	if (!row || (row.kind !== "google_update" && row.kind !== "google_conflict"))
		throw new Error("Missing Google question");
	const { kind: action, id } = row;
	const payload = reviewPayload(row, action);
	const { etag, hash } = payload;
	const choose = (
		decision: "take_google" | "later" | "keep_mine" | "send_mine" | "keep_google",
	) => {
		const answer =
			decision === "keep_mine"
				? { action: "google_update" as const, decision, etag, hash }
				: decision === "send_mine" || decision === "keep_google"
					? { action: "google_conflict" as const, decision, etag, hash }
					: { action, decision, etag, hash };
		return answerReviewItem(fixture().ctx, id, answer, "owner");
	};
	return { id, action, payload, choose };
}
async function addOther(latin = "Alex") {
	return savePerson(fixture().ctx, null, { edit: person({ latin }), baseUpdatedAt: null }, "owner");
}

async function mergeAndUndo(personId: string) {
	const { ctx, control } = fixture();
	const original = await question();
	const keeper = await addOther();
	const requests = control.requests.length;
	await mergePeople(ctx, keeper.id, personId, "owner");
	expect((await getReviewRow(ctx.db, original.id)).status).toBe("dismissed");
	await undoMergePeople(ctx, personId, "owner");
	expect(control.requests).toHaveLength(requests);
	expect(await getReviewRow(ctx.db, original.id)).toMatchObject({
		status: "open",
		person_id: personId,
		kind: original.action,
		resolution_json: null,
		resolved_at: null,
	});
	const restored = await question();
	expect(restored.id).toBe(original.id);
	expect(restored.payload.hash).not.toBe(original.payload.hash);
	expect(restored.payload).toEqual({ ...original.payload, hash: restored.payload.hash });
	return restored;
}

async function phoneUpdate() {
	const data = await setup();
	data.patch({ phoneNumbers: [phone] });
	await receive();
	const update = await question();
	expect(update.action).toBe("google_update");
	return { ...data, update };
}

it.each(["keep_mine", "take_google"] as const)(
	"accepts %s on the first attempt after undo restores an incoming update",
	async (decision) => {
		const { first, detail, google, resource, ctx } = await phoneUpdate();
		const restored = await mergeAndUndo(first.id);
		await restored.choose(decision);
		expect((await getReviewRow(ctx.db, restored.id)).status).toBe("resolved");
		const take = decision === "take_google";
		expect((await detail()).contacts).toMatchObject(take ? [{ value: "+886912345678" }] : []);
		expect(google.contacts.get(resource)?.phoneNumbers).toEqual(take ? [phone] : []);
	},
);

it("keeps a deferred update open and skips sending the restored person", async () => {
	const { first, update, google, resource } = await phoneUpdate();
	await update.choose("later");
	const restored = await mergeAndUndo(first.id);
	expect(restored.payload.deferred).toBe(true);
	expect(await send()).toMatchObject({ skipped: 1 });
	expect((await question()).payload).toEqual(restored.payload);
	expect(google.contacts.get(resource)?.phoneNumbers).toEqual([phone]);
});

it.each(["local", "Google"])("refuses a restored update after a %s edit", async (side) => {
	const { first, ctx, detail, patch, google, resource } = await phoneUpdate();
	const restored = await mergeAndUndo(first.id);
	if (side === "local") {
		const current = await detail();
		await savePerson(
			ctx,
			first.id,
			{
				edit: { ...editFromDetail(current), nickname: "Edited" },
				baseUpdatedAt: current.updatedAt,
			},
			"owner",
		);
	} else patch({ phoneNumbers: [{ ...phone, type: "Home" }] });
	const local = await detail();
	const remote = google.contacts.get(resource);
	await expect(
		restored.choose(side === "local" ? "take_google" : "keep_mine"),
	).rejects.toMatchObject({ code: "conflict" });
	expect(await detail()).toEqual(local);
	expect(google.contacts.get(resource)).toEqual(remote);
	expect((await question()).payload.hash).not.toBe(restored.payload.hash);
});

it.each(["send", "receive"])(
	"takes the restored %s conflict on the first attempt",
	async (source) => {
		const { ctx, first, patch, detail } = await setup(
			person({ latin: "Taylor" }, { nickname: "T" }),
		);
		await savePerson(
			ctx,
			first.id,
			{
				edit: { ...editFromDetail(first), nickname: "Mine" },
				baseUpdatedAt: first.updatedAt,
			},
			"owner",
		);
		patch({
			nicknames: [{ value: "Theirs" }],
			...(source === "receive" && { phoneNumbers: [phone] }),
		});
		if (source === "send") await send();
		else await receive();
		const restored = await mergeAndUndo(first.id);
		expect(restored.action).toBe("google_conflict");
		const preview = source === "send" ? restored.payload.take : restored.payload.received;
		expect(preview?.after.nickname).toEqual({ entries: [{ value: "Theirs" }] });
		await restored.choose("take_google");
		expect(await detail()).toMatchObject({
			nickname: "Theirs",
			contacts: source === "send" ? [] : [{ value: "+886912345678" }],
		});
	},
);

it("refreshes a keeper's incoming update on the first answer after a merge", async () => {
	const { first, ctx, update, detail } = await phoneUpdate();
	await mergePeople(ctx, first.id, (await addOther()).id, "owner");
	expect((await question()).payload.hash).toBe(update.payload.hash);
	await expect(update.choose("take_google")).rejects.toMatchObject({ code: "conflict" });
	expect((await detail()).contacts).toEqual([]);
	const refreshed = await question();
	expect(refreshed.payload.hash).not.toBe(update.payload.hash);
	await refreshed.choose("take_google");
	expect((await detail()).contacts).toMatchObject([{ value: "+886912345678" }]);
});

it("leaves an update without a stored preview hash dismissed on undo", async () => {
	const { first, ctx, update } = await phoneUpdate();
	const legacy = { ...update.payload };
	delete legacy.previewHash;
	await ctx.db
		.updateTable("review_item")
		.set({ payload_json: JSON.stringify(legacy) })
		.where("id", "=", update.id)
		.execute();
	await mergePeople(ctx, (await addOther()).id, first.id, "owner");
	await undoMergePeople(ctx, first.id, "owner");
	expect((await getReviewRow(ctx.db, update.id)).status).toBe("dismissed");
});

async function legacyLink() {
	const data = await setup();
	const baseline = JSON.parse(data.link.baseline_json);
	delete baseline.linkId;
	await data.ctx.db
		.updateTable("google_link")
		.set({ baseline_json: JSON.stringify(baseline) })
		.where("person_id", "=", data.first.id)
		.execute();
	return data;
}

it("accepts a restored update when merge assigned the link its first identity", async () => {
	const { first, patch, detail } = await legacyLink();
	patch({ phoneNumbers: [phone] });
	await receive();
	await (await mergeAndUndo(first.id)).choose("take_google");
	expect((await detail()).contacts).toMatchObject([{ value: "+886912345678" }]);
});

it.each(["keep_mine", "take_google"] as const)(
	"preserves a link identity assigned by merge through receive and %s",
	async (decision) => {
		const { ctx, first, link, patch } = await legacyLink();
		const keeper = await addOther("Taylor");
		await mergePeople(ctx, keeper.id, first.id, "owner");
		const identity = async () => linkIdentity((await links())[0]?.baseline_json ?? "");
		const id = await identity();
		expect(id).toBeTruthy();
		patch({ phoneNumbers: [phone] });
		await receive();
		expect(await identity()).toBe(id);
		await (await question()).choose(decision);
		expect(await identity()).toBe(id);
		await undoMergePeople(ctx, first.id, "owner");
		expect(await links()).toMatchObject([
			{ person_id: first.id, resource_name: link.resource_name },
		]);
	},
);

it("supersedes an incoming update when a send discovers two owners of a renamed contact", async () => {
	const { google, resource, patch, ctx } = await setup();
	const other = await addOther();
	await send();
	const peer = (await links()).find((row) => row.person_id === other.id);
	if (!peer) throw new Error("Expected second link");
	patch({ phoneNumbers: [phone] });
	await receive();
	const update = await question();
	expect(update.action).toBe("google_update");
	google.fold(peer.resource_name, google.rename(resource));
	expect(await send()).toMatchObject({ skipped: 1, conflicts: 1 });
	expect((await getReviewRow(ctx.db, update.id)).status).toBe("dismissed");
	expect(await open()).toMatchObject([{ kind: "google_deleted" }, { kind: "google_deleted" }]);
});

it.each(["fresh", "pending"] as const)(
	"ignores a merged contact with a %s delete reservation on full and incremental reads",
	async (reservation) => {
		const { ctx, first, google, resource } = await setup();
		const keeper = await addOther();
		await send();
		await mergePeople(ctx, keeper.id, first.id, "owner");
		await send();
		const before = await open();
		expect(before).toMatchObject([{ kind: "google_merged" }]);
		const key = reservation === "fresh" ? googleDeleteKey(first.id) : pendingDeleteKey(first.id);
		await ctx.db
			.insertInto("auth_secret")
			.values({
				key,
				value_json: before[0]?.payload_json ?? "",
				updated_at: ctx.now().toISOString(),
			})
			.execute();
		const renamed = google.rename(resource);
		google.edit(renamed, { phoneNumbers: [phone] });
		expect(await receive()).toMatchObject({ unlinked: 0, changed: 0, deleted: 0 });
		google.deleteContact(renamed);
		expect(await receive()).toMatchObject({ changed: 0, deleted: 0 });
		expect(await open()).toEqual(before);
		await expect(undoMergePeople(ctx, first.id, "owner")).rejects.toMatchObject({
			details: {
				reason: reservation === "fresh" ? "google_delete_in_progress" : "google_delete_unconfirmed",
			},
		});
	},
);

it("reviews just the added work phone and restores the previous edit from one log entry", async () => {
	const { first, patch, ctx, detail, google, resource } = await setup(
		person(
			{ latin: "Taylor" },
			{
				identities: [identity({ latin: "Studio" }, [])],
				contacts: [contact("phone", "0933333333")],
			},
		),
	);
	const original = google.contacts.get(resource)?.phoneNumbers;
	if (!Array.isArray(original)) throw new Error("Missing phone");
	patch({ phoneNumbers: [phone, ...original] });
	expect(await receive()).toMatchObject({ changed: 1, deleted: 0, unlinked: 0 });
	const { action, choose, payload } = await question();
	expect(action).toBe("google_update");
	expect(payload.google).toEqual({ phones: { entries: [], added: [phone] } });
	expect(payload.received?.destinations).toEqual([{ value: phone.value, role: "Studio" }]);
	expect(await detail()).toEqual(first);
	await choose("take_google");
	const after = await detail();
	expect(after.contacts).toEqual(first.contacts);
	expect(after.identities[0]?.contacts).toMatchObject([
		{ value: "+886912345678", extension: "123", kind: "mobile" },
	]);
	const changes = await ctx.db
		.selectFrom("change_log")
		.selectAll()
		.where("entity_id", "=", first.id)
		.where("action", "=", "update")
		.execute();
	expect(changes).toHaveLength(1);
	const edit = personEditSchema.parse(JSON.parse(changes[0]?.before_json ?? "null"));
	expect(edit).toEqual(editFromDetail(first));
	expect(await send()).toMatchObject({ unchanged: 1 });
	expect(await receive()).toMatchObject({ changed: 0 });
	const restored = await savePerson(
		ctx,
		first.id,
		{ edit, baseUpdatedAt: after.updatedAt },
		"owner",
	);
	expect(editFromDetail(restored)).toEqual(editFromDetail(first));
});
it("defers across sends and full sync, then Keep mine immediately restores just the changed field", async () => {
	const { patch, google, resource } = await setup();
	patch({ phoneNumbers: [phone] });
	await receive();
	const { id, choose } = await question();
	await choose("later");
	expect(await send()).toMatchObject({ skipped: 1 });
	const token = (await state()).syncToken;
	if (!token) throw new Error("Missing token");
	google.ageToken(token);
	expect(await receive()).toMatchObject({ changed: 0 });
	expect(await open()).toHaveLength(1);
	expect(await question()).toMatchObject({ id, payload: { deferred: true } });
	await choose("keep_mine");
	expect(google.contacts.get(resource)?.phoneNumbers).toEqual([]);
	expect(await send()).toMatchObject({ unchanged: 1 });
	expect(await receive()).toMatchObject({ changed: 0 });
});
it("takes a reading, nickname and managed labels, leaving composed fields for the next send", async () => {
	const { first, google, patch, detail, resource } = await setup(
		person(
			{ latin: "Taylor" },
			{
				nickname: "T",
				note: "Original",
				identities: [identity({ latin: "Studio" }, [{ latin: "Owner" }])],
				tags: [{ category: "region", name: "West", source: "user" }],
			},
		),
	);
	const membership = (contactGroupResourceName: string) => ({
		contactGroupMembership: { contactGroupResourceName },
	});
	const east = await createTag(fixture().ctx, { category: "region", name: "East" }, "owner");
	const group = google.addGroup(east.name, [{ key: "myNetworkTag", value: east.id }]);
	const memberships = [
		membership("contactGroups/myContacts"),
		membership(group.resourceName),
		membership("contactGroups/starred"),
	];
	patch({
		names: [{ givenName: "Changed", phoneticFamilyName: "Read" }],
		nicknames: [{ value: "Tay" }],
		organizations: [{ name: "Studio", title: "Chief" }],
		biographies: [{ value: "Google" }],
		addresses: [{ streetAddress: "123 St" }],
		memberships,
	});
	await receive();
	const { payload, choose } = await question();
	expect(payload.received?.manual).toEqual(["name", "organization", "addresses", "notes"]);
	expect(payload.google.labels).toEqual([east.name]);
	expect(payload.mine.labels).toEqual(["West"]);
	await choose("take_google");
	const current = await detail();
	expect(current).toMatchObject({
		reading: "Read",
		nickname: "Tay",
		name: first.name,
		note: "Original",
		tags: [{ id: east.id }],
		contacts: [],
		identities: first.identities,
	});
	expect(await send()).toMatchObject({ updated: 1, conflicts: 0 });
	expect(google.contacts.get(resource)).toMatchObject({
		names: [{ phoneticFamilyName: "Read" }],
		organizations: [{ title: "Owner" }],
		biographies: [{ value: "Original" }],
		addresses: [],
		memberships,
	});
	expect(await receive()).toMatchObject({ changed: 0 });
});
it("keeps local edits in other fields and sends them after Take on a conflict", async () => {
	const { ctx, patch, first, detail, google, resource } = await setup();
	await savePerson(
		ctx,
		first.id,
		{ edit: { ...editFromDetail(first), note: "Written here" }, baseUpdatedAt: first.updatedAt },
		"owner",
	);
	patch({
		emailAddresses: [{ type: "home", value: "t@example.com" }],
		urls: [{ value: "https://example.com" }],
	});
	await receive();
	const { action, choose } = await question();
	expect(action).toBe("google_conflict");
	await choose("take_google");
	expect(await detail()).toMatchObject({
		note: "Written here",
		contacts: [{ kind: "email" }, { kind: "website" }],
	});
	expect(await send()).toMatchObject({ updated: 1 });
	expect(google.contacts.get(resource)).toMatchObject({ biographies: [{ value: "Written here" }] });
});
it("pairs by value and extension after a reorder and removes only the identified detail", async () => {
	const { patch, first, detail } = await setup(
		person(
			{ latin: "Taylor" },
			{
				contacts: [
					contact("phone", "0912345678", { extension: "123" }),
					contact("phone", "0912345678", { extension: "124" }),
				],
			},
		),
	);
	patch({ phoneNumbers: [{ value: "+886912345678,124", type: "Office" }] });
	await receive();
	const { payload, choose } = await question();
	expect(payload.google.phones?.entries).toEqual([{ value: "+886912345678,124", type: "Office" }]);
	await choose("take_google");
	expect((await detail()).contacts).toMatchObject([
		{ id: first.contacts[1]?.id, label: "Office", extension: "124" },
	]);
});
it("leaves extra organizations and nicknames untouched on Keep mine", async () => {
	const { patch, control, google } = await setup();
	patch({
		organizations: [{ name: "Previous", title: "Lead" }],
		nicknames: [{ value: "A" }, { value: "B" }],
	});
	await receive();
	await (await question()).choose("keep_mine");
	expect(control.requests.some((r) => r.path.endsWith("batchUpdateContacts"))).toBe(false);
	google.ageToken((await state()).syncToken ?? "");
	expect(await receive()).toMatchObject({ changed: 0 });
});
it.each(["stop", "recreate"] as const)(
	"receives a deletion and honors %s without deleting here",
	async (decision) => {
		const { google, resource, ctx, detail, first } = await setup();
		await receive();
		google.deleteContact(resource);
		expect(await receive()).toMatchObject({ deleted: 1 });
		const [row] = await open();
		expect(row?.kind).toBe("google_deleted");
		await answerReviewItem(
			ctx,
			row?.id ?? "",
			{ action: "google_deleted", decision, resourceName: resource },
			"owner",
		);
		expect(await detail()).toEqual(first);
		if (decision === "stop") {
			google.edit(resource, { phoneNumbers: [phone] });
			expect(await receive()).toMatchObject({ changed: 0, unlinked: 0 });
			expect((await links())[0]?.deleted_in_google).toBe(1);
		} else {
			expect(await links()).toHaveLength(0);
			expect(await send()).toMatchObject({ created: 1 });
		}
	},
);
it("follows previous resource names without batchGet and skips merged people", async () => {
	const { ctx, google, resource, control, first } = await setup();
	const other = await savePerson(
		ctx,
		null,
		{ edit: person({ latin: "Alex" }), baseUpdatedAt: null },
		"owner",
	);
	await send();
	await receive();
	await mergePeople(ctx, first.id, other.id, "owner");
	const extra = (await links()).find((row) => row.person_id === other.id);
	google.edit(extra?.resource_name ?? "", { phoneNumbers: [phone] });
	const name = google.rename(resource);
	google.edit(name, { nicknames: [{ value: "New" }] });
	const start = control.requests.length;
	expect(await receive()).toMatchObject({ changed: 1, unlinked: 0 });
	expect(control.requests.slice(start).some((r) => r.path.endsWith("batchGet"))).toBe(false);
	expect(await links()).toContainEqual(
		expect.objectContaining({ resource_name: name, person_id: first.id }),
	);
	expect(await open()).toHaveLength(1);
	await (await question()).choose("take_google");
});
it("matches paging parameters, retries expired tokens, and only counts unlinked contacts", async () => {
	const { control, google, patch } = await setup();
	for (let i = 0; i < 1000; i++) google.edit(`people/c${i}`, {});
	const spy = vi.spyOn(globalThis, "fetch");
	expect(await receive()).toMatchObject({ unlinked: 1000, changed: 0 });
	const pages = () =>
		spy.mock.calls
			.filter(([url]) => String(url).includes(path))
			.map(([url]) => new URL(String(url)));
	expect(pages()).toHaveLength(2);
	const page = pages()[1];
	if (!page) throw new Error("Missing page");
	expect(Object.fromEntries(page.searchParams)).toMatchObject({
		personFields: `${mask},metadata`,
		pageSize: "1000",
		requestSyncToken: "true",
		pageToken: expect.any(String),
	});
	const bad = new URL(page);
	bad.searchParams.set("pageSize", "5");
	const bearer = [...google.access.keys()][0];
	expect((await fetch(bad, { headers: { authorization: `Bearer ${bearer}` } })).status).toBe(400);
	patch({ phoneNumbers: [phone] });
	expect(await receive()).toMatchObject({ changed: 1, unlinked: 1000 });
	google.ageToken((await state()).syncToken ?? "");
	expect(await receive()).toMatchObject({ changed: 0, unlinked: 1000 });
	expect(control.requests.some((r) => r.responseStatus === 410)).toBe(true);
	expect(await links()).toHaveLength(1);
	expect(await open()).toHaveLength(1);
});
it("ignores stale and equal instants across languages but detects a nanosecond change", async () => {
	const { ctx, link, resource, google, patch } = await setup(
		person({ latin: "Taylor", local: "王" }),
	);
	await writeSetting(ctx.db, ctx.now().toISOString(), "preferences", {
		...(await readSetting(ctx.db, "preferences")),
		language: "en",
	});
	expect(await receive()).toMatchObject({ changed: 0 });
	const time = JSON.parse(link.baseline_json).phoneNumbers.updateTime as string;
	for (const suffix of ["000000+00:00", "000001Z"]) {
		const { person } = patch({ phoneNumbers: [phone] });
		google.contacts.set(resource, {
			...person,
			metadata: {
				sources: [{ type: "CONTACT", etag: person.etag, updateTime: time.slice(0, -1) + suffix }],
			},
		});
		expect(await receive()).toMatchObject({ changed: suffix.endsWith("Z") ? 1 : 0 });
	}
	expect((await question()).action).toBe("google_update");
});
it("refuses changed copies and stale local edits before changing either side", async () => {
	const { ctx, patch, detail, first } = await setup();
	patch({ phoneNumbers: [phone] });
	await receive();
	const { choose } = await question();
	patch({ phoneNumbers: [{ ...phone, type: "Home" }] });
	await expect(choose("keep_mine")).rejects.toMatchObject({ code: "conflict" });
	const refreshed = await question();
	await savePerson(
		ctx,
		first.id,
		{ edit: { ...editFromDetail(first), nickname: "Edited" }, baseUpdatedAt: first.updatedAt },
		"owner",
	);
	await expect(refreshed.choose("take_google")).rejects.toMatchObject({ code: "conflict" });
	expect((await question()).action).toBe("google_conflict");
	expect((await detail()).contacts).toEqual([]);
});
it("rejects a different account and forgets the receive result and token on start over", async () => {
	const { ctx, client, google, connect } = await setup();
	await receive();
	expect((await state()).syncToken).toBeTruthy();
	const linkEmail = google.email;
	await client.request("/api/google/disconnect", { method: "POST" });
	google.email = "next@example.com";
	await connect();
	await expect(queueReceive(ctx)).rejects.toMatchObject({ code: "conflict" });
	await startOverGoogle(ctx, { linkEmail, email: google.email });
	expect(await state()).toEqual({ generation: 1, last: null, pending: 0, linkEmail: null });
});
it("shares the send lease and cancels during the first page without advancing the token", async () => {
	const { ctx, control } = await setup();
	control.enqueue({}, { hold: "first-page" });
	const task = receive();
	await held(control, "first-page");
	expect(control.requests.at(-1)?.path).toBe(path);
	await expect(exclusiveGoogle(ctx, async () => {})).rejects.toMatchObject({
		details: { reason: "google_busy" },
	});
	await cancelSend(ctx);
	control.release("first-page");
	expect(await task).toMatchObject({ cancelled: true });
	expect((await state()).syncToken).toBeUndefined();
});
it("receives before daily sending and holds pending questions for Review", async () => {
	const { ctx, advance, patch } = await setup();
	advance(86400000);
	await writeSetting(ctx.db, ctx.now().toISOString(), "googleOptions", {
		daily: true,
		tagIds: null,
	});
	patch({ phoneNumbers: [phone] });
	await dailySend(ctx);
	await googleWorker(ctx).idle();
	expect(await googleStatus(ctx)).toMatchObject({
		lastReceive: { changed: 1 },
		last: { skipped: 1 },
		conflicts: 1,
	});
});

it("keeps the previous token and no partial questions when a later page fails", async () => {
	const { ctx, patch, control, google } = await setup();
	await receive();
	const before = await state();
	patch({ phoneNumbers: [phone] });
	for (let i = 0; i < 1000; i++) google.edit(`people/c${i}`, {});
	control.enqueue({}, {}, { status: 403 });
	const { id } = await queueReceive(ctx);
	await googleWorker(ctx).idle();
	expect((await getJob(ctx.db, id)).status).toBe("failed");
	expect(await state()).toMatchObject({
		syncToken: before.syncToken,
		last: before.last,
		lastReceive: { httpStatus: 403, failed: 1 },
	});
	expect(await open()).toHaveLength(0);
	expect(await receive()).toMatchObject({ changed: 1, unlinked: 0 });
});
it("recognizes ErrorInfo expiry without relying on status 410", async () => {
	const { control, patch } = await setup();
	await receive();
	patch({ phoneNumbers: [phone] });
	control.enqueue(
		{},
		{
			status: 400,
			value: {
				error: {
					details: [
						{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "EXPIRED_SYNC_TOKEN" },
					],
				},
			},
		},
	);
	expect(await receive()).toMatchObject({ changed: 1 });
});
it("keeps a reset made during a receive free of the old token and result", async () => {
	const { ctx, control, google, patch } = await setup();
	patch({ phoneNumbers: [phone] });
	const { id } = await queueReceive(ctx);
	control.enqueue({}, { hold: "connections" });
	const work = googleWorker(ctx).idle();
	await held(control, "connections");
	expect(control.requests.at(-1)?.path).toBe(path);
	const email = "new@example.com";
	await writeSetting(ctx.db, ctx.now().toISOString(), "googleAuth", {
		...(await readSetting(ctx.db, "googleAuth")),
		email,
	});
	await startOverGoogle(ctx, { email, linkEmail: google.email });
	control.release("connections");
	await work;
	expect((await getJob(ctx.db, id)).result).toMatchObject({ cancelled: true });
	expect(await state()).toEqual({ generation: 1, linkEmail: null, pending: 0, last: null });
	expect(await open()).toHaveLength(0);
});
it("refreshes on an etag race during Keep mine and dismisses a later reversion", async () => {
	const { patch, control, google, resource } = await setup();
	patch({ phoneNumbers: [phone] });
	await receive();
	const { choose } = await question();
	control.enqueue({}, {}, {}, { hold: "update" });
	const answering = expect(choose("keep_mine")).rejects.toMatchObject({ code: "conflict" });
	await held(control, "update");
	expect(control.requests.at(-1)?.path).toBe("/v1/people:batchUpdateContacts");
	const newer = { type: "Home", value: "+886933333333" };
	patch({ phoneNumbers: [newer] });
	control.release("update");
	await answering;
	expect(google.contacts.get(resource)?.phoneNumbers).toEqual([newer]);
	expect((await question()).payload.google.phones?.added).toEqual([newer]);
	patch({ phoneNumbers: [] });
	await receive();
	expect(await open()).toHaveLength(0);
});
it("includes an independent phone in the preview before taking a nickname conflict", async () => {
	const { ctx, first, patch, detail } = await setup(person({ latin: "Taylor" }, { nickname: "T" }));
	await savePerson(
		ctx,
		first.id,
		{ edit: { ...editFromDetail(first), nickname: "Mine" }, baseUpdatedAt: first.updatedAt },
		"owner",
	);
	patch({ nicknames: [{ value: "Theirs" }], phoneNumbers: [phone] });
	expect(await send()).toMatchObject({ conflicts: 1 });
	const { payload, choose } = await question();
	expect(payload.received?.after).toMatchObject({
		nickname: { entries: [{ value: "Theirs" }] },
		phones: { added: [phone] },
	});
	await choose("take_google");
	expect(await detail()).toMatchObject({
		nickname: "Theirs",
		contacts: [{ value: "+886912345678" }],
	});
	expect(await receive()).toMatchObject({ changed: 0 });
});
it("keeps an accepted Google title when only an extra organization changes", async () => {
	const { ctx, first, patch, google, resource, control } = await setup(
		person(
			{ latin: "Taylor" },
			{ identities: [identity({ latin: "Studio" }, [{ latin: "Owner" }])] },
		),
	);
	const edit = editFromDetail(first);
	const title = edit.identities[0]?.titles[0];
	if (!title) throw new Error("Missing title");
	title.title.latin = "President";
	await savePerson(ctx, first.id, { edit, baseUpdatedAt: first.updatedAt }, "owner");
	const accepted = { name: "Studio", title: "Director" };
	patch({ organizations: [accepted] });
	await send();
	await (await question()).choose("keep_google");
	expect(await receive()).toMatchObject({ changed: 0 });
	const rows = [accepted, { name: "Previous", location: "Taipei" }];
	patch({ organizations: rows });
	await receive();
	await (await question()).choose("keep_mine");
	expect(google.contacts.get(resource)?.organizations).toEqual(rows);
	expect(control.requests.some((r) => r.path.endsWith("batchUpdateContacts"))).toBe(false);
});
it("settles folded links in a single snapshot and never guesses between former owners", async () => {
	const { ctx, google, resource } = await setup();
	await savePerson(ctx, null, { edit: person({ latin: "Alex" }), baseUpdatedAt: null }, "owner");
	await send();
	await receive();
	const other = (await links()).find((row) => row.resource_name !== resource);
	if (!other) throw new Error("Expected two contacts");
	const name = google.rename(resource);
	google.fold(other.resource_name, name);
	expect(await receive()).toMatchObject({ unlinked: 0, changed: 2 });
	const questions = await open();
	expect(questions).toHaveLength(2);
	for (const row of questions)
		expect(reviewPayload(row, "google_deleted").mergedWith?.resourceName).toBe(name);
});
it("does not turn matching edits or a derived unstructured name into a question", async () => {
	const { ctx, first, patch, google, resource } = await setup();
	const names = google.contacts.get(resource)?.names;
	if (!Array.isArray(names)) throw new Error("Expected names");
	await savePerson(
		ctx,
		first.id,
		{ edit: { ...editFromDetail(first), nickname: "Tay" }, baseUpdatedAt: first.updatedAt },
		"owner",
	);
	patch({ names: [{ ...names[0], unstructuredName: "Taylor" }], nicknames: [{ value: "Tay" }] });
	expect(await receive()).toMatchObject({ changed: 0 });
	expect(await open()).toHaveLength(0);
	expect(await send()).toMatchObject({ updated: 1, conflicts: 0 });
});
it("sends the local version on a received conflict and remembers Keep Google's on the next one", async () => {
	const { ctx, first, patch, google, resource, detail } = await setup(
		person({ latin: "Taylor" }, { nickname: "T" }),
	);
	await savePerson(
		ctx,
		first.id,
		{ edit: { ...editFromDetail(first), nickname: "Here" }, baseUpdatedAt: first.updatedAt },
		"owner",
	);
	patch({ nicknames: [{ value: "There" }] });
	await receive();
	await (await question()).choose("send_mine");
	expect(google.contacts.get(resource)?.nicknames).toEqual([{ value: "Here" }]);
	const local = await detail();
	await savePerson(
		ctx,
		first.id,
		{ edit: { ...editFromDetail(local), nickname: "Mine" }, baseUpdatedAt: local.updatedAt },
		"owner",
	);
	patch({ nicknames: [{ value: "Theirs" }] });
	await receive();
	await (await question()).choose("keep_google");
	google.ageToken((await state()).syncToken ?? "");
	expect(await receive()).toMatchObject({ changed: 0 });
	expect(await send()).toMatchObject({ unchanged: 1 });
	expect(google.contacts.get(resource)?.nicknames).toEqual([{ value: "Theirs" }]);
});

it.each(["role", "personal", "replaced role"])(
	"reviews the %s website deletion after keeping Google's earlier removal of its sibling",
	async (remove) => {
		const team = { type: "Team", value: "https://example.test/#/team" };
		const profile = { type: "Profile", value: "https://example.test/#/profile" };
		const other = { type: "Other", value: "https://journal.test/" };
		const role = identity({ latin: "Quill" }, [], {
			isPrimary: true,
			contacts: [contact("website", team.value, { label: team.type })],
		});
		const { ctx, first, patch, detail, google, resource } = await setup(
			person(
				{ latin: "Taylor" },
				{
					identities: [role],
					contacts: [profile, other].map(({ type, value }) =>
						contact("website", value, { label: type }),
					),
				},
			),
		);
		const edit = editFromDetail(first);
		const local = edit.contacts[1];
		expect.assert(local);
		local.label = "Mine";
		const saved = await savePerson(
			ctx,
			first.id,
			{ edit, baseUpdatedAt: first.updatedAt },
			"owner",
		);
		const remote = { ...other, type: "Journal" };
		const removingRole = remove !== "personal";
		const last = removingRole ? team : profile;
		patch({ urls: [last, remote] });
		expect(await send()).toMatchObject({ conflicts: 1, updated: 0 });
		const conflict = await question();
		expect(conflict.action).toBe("google_conflict");
		await conflict.choose("keep_google");
		let kept = await detail();
		expect(kept.contacts).toEqual(saved.contacts);
		expect(kept.identities[0]?.contacts).toEqual(saved.identities[0]?.contacts);
		const replaced = remove === "replaced role";
		if (replaced) {
			// An identical new detail has no permission to inherit an old deletion.
			const copy = editFromDetail(kept);
			const site = copy.identities[0]?.contacts[0];
			expect.assert(site);
			site.id = null;
			kept = await savePerson(
				ctx,
				first.id,
				{ edit: copy, baseUpdatedAt: kept.updatedAt },
				"owner",
			);
			expect(kept.identities[0]?.contacts[0]?.id).not.toBe(saved.identities[0]?.contacts[0]?.id);
		}
		patch({ urls: [remote] });
		expect(await receive()).toMatchObject({ changed: 1 });
		const update = await question();
		expect(update.action).toBe("google_update");
		expect(update.payload.received).toMatchObject({
			before: { websites: { removed: [last] } },
			manual: replaced ? ["websites"] : [],
		});
		await update.choose("take_google");
		const after = await detail();
		expect(after.contacts).toEqual(removingRole ? kept.contacts : kept.contacts.slice(1));
		expect(after.identities[0]?.contacts).toEqual(
			remove === "role" ? [] : kept.identities[0]?.contacts,
		);
		if (!replaced) expect(await send()).toMatchObject({ unchanged: 1, updated: 0, conflicts: 0 });
		expect(google.contacts.get(resource)?.urls).toEqual([remote]);
	},
);

it("reports Google receive status and the open kind through CLI and read-only MCP", async () => {
	const { ctx, patch } = await setup();
	patch({ phoneNumbers: [phone] });
	const { Command } = await import("commander");
	const cli = await import("../../cli/common.ts");
	const { googleCommands } = await import("../../cli/commands/google.ts");
	vi.spyOn(cli, "withRuntime").mockImplementation(async (_, work) => work(ctx));
	const output = vi.spyOn(cli, "out").mockImplementation(() => {});
	const run = async (...args: string[]) => {
		const command = new Command();
		googleCommands(command);
		await command.parseAsync(["google", ...args], { from: "user" });
	};
	await run("receive", "--json");
	expect(JSON.parse(output.mock.calls[0]?.[0] ?? "")).toMatchObject({ changed: 1 });
	await run("status");
	expect(output).toHaveBeenCalledWith(expect.stringContaining("Last receive: 2026"));
	await run("receive");
	expect(output).toHaveBeenCalledWith(expect.stringContaining("Changed: 0"));
	const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
	const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
	const { createMcpServer } = await import("../mcp/server.ts");
	const [local, remote] = InMemoryTransport.createLinkedPair();
	const server = createMcpServer(ctx, { scope: "read", actor: "token:test" });
	const client = new Client({ name: "test", version: "1" });
	try {
		await server.connect(remote);
		await client.connect(local);
		const read = async (name: string) => {
			const result = await client.callTool({ name, arguments: {} });
			const [item] = Array.isArray(result.content) ? result.content : [];
			return JSON.parse(item.text);
		};
		expect(await read("get_dashboard")).toMatchObject({ review: { byKind: { google_update: 1 } } });
		const status = await read("get_google_sync_status");
		expect(status).toMatchObject({ conflicts: 1, lastReceive: { changed: 0 } });
		expect(status).not.toHaveProperty("syncToken");
		expect(status).not.toHaveProperty("syncParams");
		await enableDaily();
		fixture().control.enqueue({}, { status: 403 });
		await dailySend(ctx);
		await googleWorker(ctx).idle();
		output.mockClear();
		await run("status");
		const failed = await read("get_google_sync_status");
		expect(failed.lastReceive).toMatchObject({ dailyStopped: true, httpStatus: 403 });
		for (const message of [
			"Daily sync stopped while receiving",
			"每日同步在接收變更時停止",
			`at the last full read on ${localDate(ctx.config.timeZone, new Date(status.lastReceive.at))}`,
			`上次完整讀取（${localDate(ctx.config.timeZone, new Date(status.lastReceive.at))}）`,
		]) {
			expect(output).toHaveBeenCalledWith(expect.stringContaining(message));
			expect(failed.receiveNotes).toContainEqual(expect.stringContaining(message));
		}
	} finally {
		await client.close();
	}
});
it("retains the past-job guard when Keep Google's declines a move during receive", async () => {
	const { ctx, patch, google, resource } = await setup(
		person(
			{ latin: "Taylor" },
			{ identities: [identity({ latin: "North" }, [{ latin: "Director" }])] },
		),
	);
	await ctx.db.updateTable("organization").set({ name_latin: "South" }).execute();
	const north = { name: "North", title: "VP" };
	patch({ organizations: [north] });
	await receive();
	await (await question()).choose("keep_google");
	expect(JSON.parse((await links())[0]?.baseline_json ?? "{}").organizations.keptPastJob).toBe(
		true,
	);
	await ctx.db.updateTable("identity_title").set({ title_latin: "Chair" }).execute();
	expect(await send()).toMatchObject({ conflicts: 1 });
	await (await question()).choose("send_mine");
	expect(google.contacts.get(resource)?.organizations).toMatchObject([
		{ name: "South", title: "Chair" },
		north,
	]);
});
it("refuses a mismatched contact kind and leaves ambiguous nicknames for manual editing", async () => {
	const { ctx, first, patch, detail } = await setup(
		person({ latin: "Taylor" }, { nickname: "T", contacts: [contact("phone", "0912345678")] }),
	);
	const edit = editFromDetail(first);
	const original = edit.contacts[0];
	if (!original) throw new Error("Expected a contact");
	original.kind = "email";
	original.value = "taylor@example.com";
	await savePerson(ctx, first.id, { edit, baseUpdatedAt: first.updatedAt }, "owner");
	patch({
		phoneNumbers: [{ value: "+886912345678", type: "Office" }],
		nicknames: [{ value: "A" }, { value: "B" }],
	});
	await receive();
	const { payload, choose } = await question();
	expect(payload.received?.manual).toEqual(["nickname", "phones"]);
	await choose("take_google");
	expect(await detail()).toMatchObject({
		nickname: "T",
		contacts: [{ kind: "email", value: "taylor@example.com" }],
	});
});
it("reports google_busy on a receive worker excluded by the send lease", async () => {
	const { ctx } = await setup();
	const { id } = await queueReceive(ctx);
	await ctx.db.updateTable("job").set({ attempts: 3 }).where("id", "=", id).execute();
	await exclusiveGoogle(ctx, () => googleWorker(ctx).idle());
	expect(await googleStatus(ctx)).toMatchObject({
		last: { created: 1 },
		lastReceive: { jobId: id, error: "busy", reason: "google_busy", failed: 1 },
	});
});

const mobile = contact("mobile", "0912345678");
const duplicate = { type: "work", value: "+886 912 345 678" };

async function withDuplicate(decision: "keep_mine" | "take_google" = "take_google") {
	const test = await setup(person({ latin: "Taylor" }, { contacts: [mobile] }));
	const ours = test.google.contacts.get(test.resource)?.phoneNumbers;
	if (!Array.isArray(ours)) throw new Error("Missing mobile");
	await receive();
	test.patch({ phoneNumbers: [...ours, duplicate] });
	await receive();
	const { payload, choose } = await question();
	expect(payload.received?.manual).toEqual(["phones"]);
	await choose(decision);
	expect((await test.detail()).contacts).toEqual(test.first.contacts);
	return { ...test, ours };
}

it.each(["keep_mine", "take_google"] as const)(
	"keeps our mobile when Google drops a duplicate after %s",
	async (decision) => {
		const { patch, first, detail, ours } = await withDuplicate(decision);
		patch({ phoneNumbers: ours });
		await receive();
		const { payload, choose } = await question();
		expect(payload.received?.manual).toEqual(["phones"]);
		await choose("take_google");
		expect((await detail()).contacts).toEqual(first.contacts);
	},
);

it.each([
	["label", { ...duplicate, type: "home" }],
	["format", { ...duplicate, value: "+886912345678" }],
	["number", { ...duplicate, value: "+886933333333" }],
] as const)("leaves a Google-only duplicate %s change for manual editing", async (_, changed) => {
	const { patch, first, detail, ours } = await withDuplicate();
	patch({ phoneNumbers: [...ours, changed] });
	await receive();
	const { payload, choose } = await question();
	expect(payload.received).toMatchObject({ manual: ["phones"], destinations: [] });
	await choose("take_google");
	expect((await detail()).contacts).toEqual(first.contacts);
});

async function relabelDuplicate(...added: (typeof mobile)[]) {
	const { ctx, detail, patch, ours } = await withDuplicate();
	const current = await detail();
	const edit = editFromDetail(current);
	edit.contacts.push(...added);
	const before = await savePerson(
		ctx,
		current.id,
		{ edit, baseUpdatedAt: current.updatedAt },
		"owner",
	);
	patch({ phoneNumbers: [...ours, { ...duplicate, type: "home" }] });
	await receive();
	return { before, detail, ...(await question()) };
}

it("leaves a relabel for manual editing when two unreserved phones match", async () => {
	const { before, detail, payload, choose } = await relabelDuplicate(mobile, mobile);
	expect(payload.received?.manual).toEqual(["phones"]);
	await choose("take_google");
	expect((await detail()).contacts).toEqual(before.contacts);
});

it("relabels only the unique unreserved phone when the Google row has no local ID", async () => {
	const { before, detail, choose } = await relabelDuplicate(mobile);
	await choose("take_google");
	expect((await detail()).contacts).toEqual([
		before.contacts[0],
		{ ...before.contacts[1], label: "住家" },
	]);
});

it("keeps our number through the send and receive after taking a duplicate removal", async () => {
	const { patch, first, detail, google, resource, ours } = await withDuplicate();
	patch({ phoneNumbers: ours });
	await receive();
	await (await question()).choose("take_google");
	expect(await send()).toMatchObject({ unchanged: 1 });
	expect(await receive()).toMatchObject({ changed: 0 });
	expect(await open()).toHaveLength(0);
	expect(google.contacts.get(resource)?.phoneNumbers).toEqual(ours);
	expect((await detail()).contacts).toEqual(first.contacts);
});

it("reserves unchanged values even when the agreement has no contact IDs", async () => {
	const { ctx, patch, detail, first, ours } = await withDuplicate();
	const baseline = JSON.parse((await links())[0]?.baseline_json ?? "{}");
	delete baseline.phoneNumbers.contactIds;
	await ctx.db
		.updateTable("google_link")
		.set({ baseline_json: JSON.stringify(baseline) })
		.execute();
	patch({ phoneNumbers: ours });
	await receive();
	await (await question()).choose("take_google");
	expect((await detail()).contacts).toEqual(first.contacts);
});

it("reserves the exact second phone before matching the first by number", async () => {
	const { patch, detail, first, google, resource } = await setup(
		person(
			{ latin: "Taylor" },
			{
				contacts: [
					{ ...mobile, label: "First" },
					{ ...mobile, label: "Second" },
				],
			},
		),
	);
	const original = google.contacts.get(resource)?.phoneNumbers;
	if (!Array.isArray(original)) throw new Error("Missing phones");
	patch({ phoneNumbers: [original[1]] });
	await receive();
	await (await question()).choose("take_google");
	expect((await detail()).contacts).toEqual([first.contacts[1]]);
});

it("does not choose between indistinguishable phones when one disappears", async () => {
	const { patch, first, detail, google, resource } = await setup(
		person(
			{ latin: "Taylor" },
			{
				contacts: [mobile, mobile],
			},
		),
	);
	const original = google.contacts.get(resource)?.phoneNumbers;
	if (!Array.isArray(original)) throw new Error("Missing phones");
	patch({ phoneNumbers: original.slice(1) });
	await receive();
	const { payload, choose } = await question();
	expect(payload.received?.manual).toEqual(["phones"]);
	await choose("take_google");
	expect((await detail()).contacts).toEqual(first.contacts);
});

it("does not delete a bilingual detail when one script disappears", async () => {
	const { patch, first, detail } = await setup(
		person(
			{ latin: "Taylor" },
			{
				contacts: [{ ...mobile, valueLatin: "0912-345-678" }],
			},
		),
	);
	patch({ phoneNumbers: [] });
	await receive();
	const { payload, choose } = await question();
	expect(payload.received?.manual).toEqual(["phones"]);
	await choose("take_google");
	expect((await detail()).contacts).toEqual(first.contacts);
});

it("leaves a Google group for manual editing when two tags share it", async () => {
	const { ctx, google, patch, detail } = await setup();
	const tags = [];
	for (const category of ["region", "custom"] as const)
		tags.push(await createTag(ctx, { category, name: "West" }, "owner"));
	const group = google.addGroup(
		"West",
		tags.map((tag) => ({ key: "myNetworkTag", value: tag.id })),
	);
	patch({
		memberships: [{ contactGroupMembership: { contactGroupResourceName: group.resourceName } }],
	});
	await receive();
	const { payload, choose } = await question();
	expect(payload.received?.manual).toEqual(["labels"]);
	await choose("take_google");
	expect((await detail()).tags).toEqual([]);
});

it("does not add a relabelled Google entry whose local match is gone", async () => {
	const { ctx, first, patch, detail, ours } = await withDuplicate();
	await savePerson(
		ctx,
		first.id,
		{ edit: { ...editFromDetail(first), contacts: [] }, baseUpdatedAt: first.updatedAt },
		"owner",
	);
	patch({ phoneNumbers: [...ours, { ...duplicate, type: "home" }] });
	await receive();
	const { payload, choose } = await question();
	expect(payload.received?.manual).toEqual(["phones"]);
	await choose("take_google");
	expect((await detail()).contacts).toEqual([]);
});

it.each([
	["zh-TW", ["公司手機", "總機", "住家", "首頁", "私人專線"]],
	["en", ["Work mobile", "Main", "Home", "Home page", "私人專線"]],
] as const)("uses %s export labels and preserves custom types", async (language, labels) => {
	const { ctx, patch, detail } = await setup();
	await writeSetting(ctx.db, ctx.now().toISOString(), "preferences", {
		...(await readSetting(ctx.db, "preferences")),
		language,
	});
	patch({
		phoneNumbers: [phone, { value: "+886222222222", type: "main" }],
		emailAddresses: [{ value: "t@example.com", type: "home" }],
		urls: [
			{ value: "https://example.com", type: "homePage" },
			{ value: "https://example.org", type: "私人專線" },
		],
	});
	await receive();
	await (await question()).choose("take_google");
	expect((await detail()).contacts.map((c) => c.label).sort()).toEqual([...labels].sort());
});

it("translates a mobile relabel and keeps it when the type becomes unknown", async () => {
	const { patch, detail } = await setup(person({ latin: "Taylor" }, { contacts: [mobile] }));
	for (const type of [{ type: "home" }, { type: "futureType", formattedType: "Future type" }, {}]) {
		patch({ phoneNumbers: [{ value: "+886912345678", ...type }] });
		await receive();
		await (await question()).choose("take_google");
		expect((await detail()).contacts).toMatchObject([{ kind: "mobile", label: "住家" }]);
	}
});

it.each([
	["stopped", "incremental"],
	["archived", "incremental"],
	["stopped", "full"],
	["archived", "full"],
])("skips lookup and review for %s links during %s reads after deletion", async (status, read) => {
	const { ctx, first, google, resource, control } = await setup();
	if (read === "incremental") await receive();
	if (status === "archived") await archivePerson(ctx, first.id, "owner");
	else await ctx.db.updateTable("google_link").set({ deleted_in_google: 1 }).execute();
	google.deleteContact(resource);
	const start = control.requests.length;
	expect(await receive()).toMatchObject({ deleted: 0, changed: 0, unlinked: 0 });
	const lookups = control.requests.slice(start).filter((r) => r.path.endsWith("batchGet"));
	expect(lookups).toHaveLength(0);
	expect(await open()).toHaveLength(0);
});

it("keeps the newer question when an older copy arrives out of order", async () => {
	const { google, patch, resource } = await setup();
	const older = patch({ nicknames: [{ value: "Earlier" }] }).person;
	patch({ nicknames: [{ value: "Latest" }] });
	await receive();
	const before = await question();
	patch({});
	google.contacts.set(resource, older);
	expect(await receive()).toMatchObject({ changed: 0 });
	expect((await question()).payload).toEqual(before.payload);
});

it("keeps Decide later when a newer copy replaces the question", async () => {
	const { patch } = await setup();
	patch({ phoneNumbers: [phone] });
	await receive();
	await (await question()).choose("later");
	patch({ nicknames: [{ value: "New" }] });
	expect(await receive()).toMatchObject({ changed: 1 });
	expect((await question()).payload).toMatchObject({
		deferred: true,
		google: { nickname: { added: [{ value: "New" }] } },
	});
});

it("excludes unlinked tombstones from a full read", async () => {
	const { connect, control } = fixture();
	await connect();
	control.enqueue(
		{},
		{
			value: {
				connections: [{ resourceName: "people/gone", metadata: { deleted: true } }],
				nextSyncToken: "next",
			},
		},
	);
	expect(await receive()).toMatchObject({ unlinked: 0, deleted: 0 });
});

it.each(["abort", "lease loss"])(
	"rolls back staged questions and token on %s during processing",
	async (failure) => {
		const { ctx, patch } = await setup();
		await receive();
		const before = await state();
		patch({ phoneNumbers: [phone] });
		const { id } = await queueReceive(ctx);
		const controller = new AbortController();
		const run = {
			id,
			kind: "google_receive",
			attempt: 1,
			maxAttempts: 4,
			signal: controller.signal,
		};
		const ask = linkActions.askGoogle;
		const staged = vi.spyOn(linkActions, "askGoogle").mockImplementation(async (...args) => {
			await ask(...args);
			if (failure === "abort") controller.abort();
			else vi.spyOn(performance, "now").mockReturnValue(performance.now() + 31000);
		});
		await expect(exclusiveGoogle(ctx, () => runReceive(ctx, run, {}))).rejects.toMatchObject(
			failure === "abort" ? { name: "AbortError" } : { details: { reason: "google_busy" } },
		);
		expect(staged).toHaveBeenCalledOnce();
		expect(await state()).toEqual(before);
		expect(await open()).toHaveLength(0);
	},
);

it.each(["take_google", "later"] as const)(
	"refuses %s if the question changes during the label lookup",
	async (decision) => {
		const { ctx, patch, first, detail } = await setup();
		patch({ phoneNumbers: [phone] });
		await receive();
		const { id, choose, payload } = await question();
		const request = globalThis.fetch;
		const replacement = JSON.stringify({ ...payload, hash: "replaced" });
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			if (String(input).includes("/v1/contactGroups?"))
				await ctx.db
					.updateTable("review_item")
					.set({ payload_json: replacement })
					.where("id", "=", id)
					.execute();
			return request(input, init);
		});
		await expect(choose(decision)).rejects.toMatchObject({ code: "conflict" });
		expect((await question()).payload.hash).toBe("replaced");
		expect(await detail()).toEqual(first);
	},
);

it("refuses an etag-only change even when the preview hash still matches", async () => {
	const { patch, google, resource, detail } = await setup();
	const { person } = patch({ phoneNumbers: [phone] });
	await receive();
	const { choose, payload } = await question();
	google.contacts.set(resource, {
		...person,
		etag: "new",
		metadata: { sources: person.metadata.sources.map((source) => ({ ...source, etag: "new" })) },
	});
	await expect(choose("take_google")).rejects.toMatchObject({ code: "conflict" });
	expect((await question()).payload).toMatchObject({ hash: payload.hash, etag: "new" });
	expect((await detail()).contacts).toEqual([]);
});

it("refuses Take and opens a deletion when the reviewed copy vanished", async () => {
	const { patch, google, resource, first, detail } = await setup();
	patch({ phoneNumbers: [phone] });
	await receive();
	const { choose } = await question();
	google.deleteContact(resource);
	await expect(choose("take_google")).rejects.toMatchObject({ code: "conflict" });
	expect(await open()).toMatchObject([{ kind: "google_deleted" }]);
	expect(await detail()).toEqual(first);
});

async function enableDaily() {
	const { ctx, advance } = fixture();
	await writeSetting(ctx.db, ctx.now().toISOString(), "googleOptions", {
		daily: true,
		tagIds: null,
	});
	// A pre-upgrade run has only last.at. Today's send already used this day.
	await dailySend(ctx);
	expect((await googleStatus(ctx)).active).toBe(false);
	advance(86400000);
}

it("stops at a failed daily receive and remembers the queued day across restart", async () => {
	const { ctx, runtime, control, advance, first } = await setup();
	await receive();
	const before = await state();
	await savePerson(
		ctx,
		first.id,
		{
			edit: { ...editFromDetail(first), contacts: [mobile] },
			baseUpdatedAt: first.updatedAt,
		},
		"owner",
	);
	await enableDaily();
	const start = control.requests.length;
	control.enqueue({}, { status: 400 }, { status: 400 });
	await dailySend(ctx);
	expect((await state()).dailyDay).toBe(localDate(ctx.config.timeZone, ctx.now()));
	await googleWorker(ctx).idle();
	const restarted = await runtime.reopen();
	for (let tick = 0; tick < 3; tick++) {
		advance(60000);
		await dailySend(restarted.ctx);
		await googleWorker(restarted.ctx).idle();
	}
	const jobs = await restarted.ctx.db
		.selectFrom("job")
		.select(["status", "attempts"])
		.where("payload_json", "=", JSON.stringify("daily"))
		.execute();
	expect(jobs).toEqual([{ status: "failed", attempts: 1 }]);
	expect(control.requests.slice(start).filter((r) => r.path === path)).toHaveLength(2);
	expect(control.requests.some((r) => r.path.endsWith("batchUpdateContacts"))).toBe(false);
	expect(await state()).toMatchObject({
		last: before.last,
		lastReceive: {
			failed: 1,
			httpStatus: 400,
			dailyStopped: true,
			fullReadAt: before.lastReceive?.fullReadAt,
		},
	});
	expect((await state()).syncToken).toBeUndefined();
	advance(86400000);
	await dailySend(restarted.ctx);
	await googleWorker(restarted.ctx).idle();
	expect((await state()).last).toMatchObject({ updated: 1 });
});

it("does not restart a daily run cancelled during receive on the next tick", async () => {
	const { ctx, advance, control } = await setup();
	await enableDaily();
	const before = await state();
	control.enqueue({}, { hold: "connections" });
	await dailySend(ctx);
	const work = googleWorker(ctx).idle();
	await held(control, "connections");
	expect(control.requests.at(-1)?.path).toBe(path);
	await cancelSend(ctx);
	control.release("connections");
	await work;
	advance(60000);
	await dailySend(ctx);
	expect(await googleStatus(ctx)).toMatchObject({
		active: false,
		last: before.last,
		lastReceive: { cancelled: true, dailyStopped: true },
	});
	expect((await state()).lastReceive?.unlinked).toBeUndefined();
});

it("rolls back the daily enqueue if recording the day fails", async () => {
	const { ctx } = await setup();
	await enableDaily();
	const settings = await import("../domain/settings.ts");
	const fail = vi.spyOn(settings, "writeSetting").mockRejectedValueOnce(new Error("write failed"));
	await expect(dailySend(ctx)).rejects.toThrow("write failed");
	fail.mockRestore();
	expect((await googleStatus(ctx)).active).toBe(false);
	expect((await state()).dailyDay).toBeUndefined();
	await dailySend(ctx);
	expect((await googleStatus(ctx)).active).toBe(true);
});

it("retries the same daily job after a retryable receive failure", async () => {
	const { ctx, advance, control } = await setup();
	await enableDaily();
	control.enqueue({}, { value: {} });
	await dailySend(ctx);
	await googleWorker(ctx).idle();
	const { id } = await ctx.db
		.selectFrom("job")
		.select("id")
		.where("payload_json", "=", JSON.stringify("daily"))
		.executeTakeFirstOrThrow();
	expect(await getJob(ctx.db, id)).toMatchObject({ attempts: 1, status: "queued" });
	advance(60000);
	await dailySend(ctx);
	await googleWorker(ctx).idle();
	expect(await getJob(ctx.db, id)).toMatchObject({ attempts: 2, status: "done" });
	expect((await state()).last).toMatchObject({ jobId: id, unchanged: 1 });
});

it.each(["pageSize=5", undefined])(
	"reads in full before using a token with incompatible parameters %s",
	async (syncParams) => {
		const { ctx, google } = await setup();
		google.edit("people/u0", {});
		await receive();
		const before = await state();
		expect(Object.fromEntries(new URLSearchParams(before.syncParams))).toEqual({
			personFields: `${mask},metadata`,
			sources: "READ_SOURCE_TYPE_CONTACT",
			pageSize: "1000",
			requestSyncToken: "true",
		});
		await writeSetting(ctx.db, ctx.now().toISOString(), "googleRun", { ...before, syncParams });
		const spy = vi.spyOn(globalThis, "fetch");
		expect(await receive()).toMatchObject({ unlinked: 1 });
		const calls = spy.mock.calls.filter(([url]) => String(url).includes(path));
		expect(calls).toHaveLength(1);
		expect(String(calls[0]?.[0])).not.toContain("syncToken=");
		expect((await state()).syncParams).toEqual(before.syncParams);
	},
);

it("falls back once on a rejected sync token and saves the full read", async () => {
	const { ctx, control, google } = await setup();
	await receive();
	await writeSetting(ctx.db, ctx.now().toISOString(), "googleRun", {
		...(await state()),
		syncToken: "unknown",
	});
	google.edit("people/u0", {});
	const start = control.requests.length;
	expect(await receive()).toMatchObject({ unlinked: 1 });
	expect(
		control.requests
			.slice(start)
			.filter((r) => r.path === path)
			.map((r) => r.responseStatus),
	).toEqual([400, 200]);
	expect((await state()).syncToken).not.toBe("unknown");
});

async function failReceive() {
	const { ctx } = fixture();
	const { id } = await queueReceive(ctx);
	await googleWorker(ctx).idle();
	expect(await getJob(ctx.db, id)).toMatchObject({ status: "failed", attempts: 1 });
	return (await googleStatus(ctx)).lastReceive;
}

it("fails a 400 on the first full read without reporting an unlinked count", async () => {
	const { control } = await setup();
	control.enqueue({}, { status: 400 });
	const result = await failReceive();
	expect(result).toMatchObject({ failed: 1, httpStatus: 400 });
	expect(result).not.toHaveProperty("unlinked");
	expect(result).not.toHaveProperty("fullReadAt");
	expect(control.requests.filter((r) => r.path === path)).toHaveLength(1);
});

it("discards an incompatible sync token even if the full read fails", async () => {
	const { ctx, control } = await setup();
	await receive();
	const before = await state();
	expect(before.syncToken).toBeTruthy();
	await writeSetting(ctx.db, ctx.now().toISOString(), "googleRun", {
		...before,
		syncParams: "pageSize=5",
	});
	control.enqueue({}, { status: 403 });
	expect(await failReceive()).toMatchObject({ httpStatus: 403 });
	expect((await state()).syncToken).toBeUndefined();
	expect((await state()).syncParams).toBeUndefined();
});

it("preserves the sync token when OAuth refresh returns a 400", async () => {
	const { control } = await setup();
	await receive();
	const { syncToken } = await state();
	expect(syncToken).toBeTruthy();
	// The emulator's default OAuth 400 is invalid_grant, which forces a reconnect.
	const request = globalThis.fetch;
	vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) =>
		String(url).endsWith("/token")
			? Response.json({ error: "invalid_client" }, { status: 400 })
			: request(url, init),
	);
	const start = control.requests.length;
	expect(await failReceive()).toMatchObject({ httpStatus: 400 });
	expect((await state()).syncToken).toBe(syncToken);
	expect(control.requests.slice(start).filter((r) => r.path === path)).toHaveLength(0);
});

it("retains the unlinked total and date through quiet, changed and failed reads", async () => {
	const { google, control, advance } = await setup();
	for (let i = 0; i < 3; i++) google.edit(`people/u${i}`, {});
	const first = await receive();
	const snapshot = { unlinked: 3, fullReadAt: first?.at };
	expect(first).toMatchObject(snapshot);
	advance(86400000);
	expect(await receive()).toMatchObject(snapshot);
	google.edit("people/u0", { names: [{ givenName: "Edited" }] });
	expect(await receive()).toMatchObject(snapshot);
	google.deleteContact("people/u1");
	control.enqueue({}, { status: 403 });
	expect(await failReceive()).toMatchObject(snapshot);
	google.ageToken((await state()).syncToken ?? "");
	const full = await receive();
	expect(full).toMatchObject({ unlinked: 2, fullReadAt: full?.at });
	expect(full?.fullReadAt).not.toEqual(first?.fullReadAt);
});

it("confirms a deletion omitted from the full listing after expiry", async () => {
	const { google, resource, first, detail } = await setup();
	await receive();
	google.deleteContact(resource);
	google.ageToken((await state()).syncToken ?? "");
	expect(await receive()).toMatchObject({ deleted: 1 });
	const questions = await open();
	expect(questions).toMatchObject([{ kind: "google_deleted" }]);
	await send();
	expect(await open()).toEqual(questions);
	expect(await detail()).toEqual(first);
});

it("reviews a renamed contact found only by lookup after a full listing", async () => {
	const { google, resource, control, first } = await setup();
	const moved = google.rename(resource);
	google.edit(moved, { phoneNumbers: [phone] });
	control.enqueue({}, { value: { connections: [], nextSyncToken: "next" } });
	expect(await receive()).toMatchObject({ changed: 1, deleted: 0, unlinked: 0 });
	expect(await links()).toMatchObject([{ person_id: first.id, resource_name: moved }]);
	expect(await question()).toMatchObject({
		action: "google_update",
		payload: { resourceName: moved, google: { phones: { added: [phone] } } },
	});
});

it("resolves an omitted former name on full read without counting the new name as unlinked", async () => {
	const { google, resource, control } = await setup();
	const moved = google.rename(resource);
	google.edit(moved, { phoneNumbers: [phone] });
	expect(await receive()).toMatchObject({ changed: 1, deleted: 0, unlinked: 0 });
	expect(await links()).toMatchObject([{ resource_name: moved }]);
	expect(control.requests.filter((r) => r.path.endsWith("batchGet"))).toHaveLength(1);
	expect((await question()).payload.resourceName).toBe(moved);
});

it("does not treat a missing lookup response as NOT_FOUND", async () => {
	const { google, resource, control, ctx } = await setup();
	google.deleteContact(resource);
	control.enqueue({}, {}, { value: { responses: [] } });
	const { id } = await queueReceive(ctx);
	await googleWorker(ctx).idle();
	expect(await getJob(ctx.db, id)).toMatchObject({ status: "queued", attempts: 1 });
	expect((await state()).syncToken).toBeUndefined();
	expect(await open()).toHaveLength(0);
});

it("hides a legacy per-receive count until a full read supplies its date", async () => {
	const { ctx } = await setup();
	await receive();
	const run = await state();
	if (!run.lastReceive) throw new Error("Missing receive");
	delete run.lastReceive.fullReadAt;
	await writeSetting(ctx.db, ctx.now().toISOString(), "googleRun", run);
	expect((await googleStatus(ctx)).lastReceive).not.toHaveProperty("unlinked");
});

it.each(["sequential", "running", "expired"])(
	"asks again after undo clears the receive token (%s)",
	async (when) => {
		const { ctx, first, control, patch, advance, resource, google } = await setup(
			person({ latin: "Keeper" }, { contacts: [contact("mobile", "0912-111-222")] }),
		);
		const source = await savePerson(
			ctx,
			null,
			{
				edit: person({ latin: "Source" }, { contacts: [contact("mobile", "0911-555-666")] }),
				baseUpdatedAt: null,
			},
			"owner",
		);
		await mergePeople(ctx, first.id, source.id, "owner");
		expect(await send()).toMatchObject({ updated: 1 });
		const rows = google.contacts.get(resource)?.phoneNumbers as Array<Record<string, unknown>>;
		patch({
			phoneNumbers: rows.map((row) =>
				row.value === "+886911555666" ? { ...row, value: "+886933777888" } : row,
			),
		});
		expect(await receive()).toMatchObject({ changed: 1 });
		expect((await open()).map((q) => q.kind)).toEqual(["google_update"]);
		expect((await state()).syncToken).toBeTruthy();
		const undo = () => undoMergePeople(ctx, source.id, "owner");
		const paths = () => control.requests.slice(-3).map((r) => r.path);
		const listing = ["/token", path, "/v1/contactGroups"];
		if (when !== "sequential") {
			control.enqueue({}, {}, { hold: "labels" });
			const { id } = await queueReceive(ctx);
			await ctx.db.updateTable("job").set({ max_attempts: 1 }).where("id", "=", id).execute();
			const running = googleWorker(ctx).idle();
			await held(control, "labels");
			try {
				expect(paths()).toEqual(listing);
				if (when === "expired") {
					advance(46_000);
					await undo();
				} else
					await expect(undo()).rejects.toMatchObject({
						code: "busy",
						details: { reason: "google_busy" },
					});
			} finally {
				control.release("labels");
				await running;
			}
		}
		if (when !== "expired") await undo();
		expect(await open()).toEqual([]);
		expect((await state()).syncToken).toBeUndefined();
		expect(await receive()).toMatchObject({ changed: 1 });
		expect(paths()).toEqual(listing);
	},
);

it("rejects a receive if the stored token changed during listing even with a live lease", async () => {
	const { ctx, control, patch } = await setup();
	await receive();
	patch({ phoneNumbers: [phone] });
	control.enqueue({}, {}, { hold: "labels" });
	const { id } = await queueReceive(ctx);
	await ctx.db.updateTable("job").set({ max_attempts: 1 }).where("id", "=", id).execute();
	const running = googleWorker(ctx).idle();
	await held(control, "labels");
	try {
		await writeSetting(ctx.db, ctx.now().toISOString(), "googleRun", {
			...(await state()),
			syncToken: undefined,
			syncParams: undefined,
		});
	} finally {
		control.release("labels");
		await running;
	}
	expect((await state()).syncToken).toBeUndefined();
	expect((await state()).lastReceive?.reason).toBe("google_busy");
	expect(await open()).toEqual([]);
	expect(await receive()).toMatchObject({ changed: 1 });
});

it.each(["remove", "add"])(
	"reviews a Google replacement before a local phone %s",
	async (action) => {
		const { ctx, patch, detail, first, link } = await setup(
			person({ latin: "Taylor" }, { contacts: [contact("mobile", "0912-111-222")] }),
		);
		patch({ phoneNumbers: [{ type: "Mobile", value: "+886933777888" }] });
		const edit = editFromDetail(await detail());
		if (action === "remove") edit.contacts = [];
		else edit.contacts.push(contact("mobile", "0911-555-666"));
		await savePerson(ctx, first.id, { edit, baseUpdatedAt: null }, "owner");
		expect(await send()).toMatchObject({ conflicts: 1, updated: 0 });
		expect(await receive()).toMatchObject({ changed: 0 });
		const { payload } = await question();
		expect(JSON.stringify(payload.received?.before)).toContain("+886912111222");
		expect(JSON.stringify(payload.received?.after)).toContain("+886933777888");
		expect(JSON.stringify(payload.received)).not.toContain("+886911555666");
		const saved = JSON.parse((await links())[0]?.baseline_json ?? "{}").phoneNumbers;
		expect(saved.updateTime).toBe(JSON.parse(link.baseline_json).phoneNumbers.updateTime);
	},
);

it.each(["added", "relabelled", "removed"])(
	"a sibling send asks about a Google phone %s since the agreement",
	async (change) => {
		const { ctx, first, patch } = await setup(
			person({ latin: "Taylor" }, { contacts: [contact("mobile", "0912-111-222")] }),
		);
		const original = { value: "+886912111222", type: "Mobile" };
		const extra = { value: "+886933777888", type: "Work" };
		patch({
			phoneNumbers:
				change === "added"
					? [original, extra]
					: change === "removed"
						? []
						: [{ ...original, type: "Custom" }],
		});
		const edit = editFromDetail(first);
		edit.contacts.push(contact("mobile", "0911-555-666"));
		await savePerson(ctx, first.id, { edit, baseUpdatedAt: null }, "owner");
		expect(await send()).toMatchObject({ conflicts: 1, updated: 0 });
		expect(await receive()).toMatchObject({ changed: 0 });
		const { payload } = await question();
		expect(JSON.stringify(payload.received)).toContain(
			change === "added" ? extra.value : change === "removed" ? original.value : "Custom",
		);
		expect(JSON.stringify(payload.received)).not.toContain("+886911555666");
	},
);

it("reviews a Google title and additional employer before sending a local department", async () => {
	const { ctx, first, patch } = await setup(
		person(
			{ latin: "Taylor" },
			{ identities: [identity({ latin: "North" }, [{ latin: "Lead" }])] },
		),
	);
	patch({ organizations: [{ name: "North", title: "VP" }, { name: "East" }] });
	const edit = editFromDetail(first);
	const role = edit.identities[0];
	expect.assert(role);
	role.department.latin = "Sales";
	await savePerson(ctx, first.id, { edit, baseUpdatedAt: null }, "owner");
	expect(await send()).toMatchObject({ conflicts: 1, updated: 0 });
	expect(await receive()).toMatchObject({ changed: 0 });
	const { payload } = await question();
	expect(JSON.stringify(payload.received?.before)).toContain("Lead");
	expect(JSON.stringify(payload.received?.after)).toContain("VP");
	expect(JSON.stringify(payload.received?.after)).toContain("East");
	expect(JSON.stringify(payload.received)).not.toContain("Sales");
});

it("remembers matching edits through token expiry and a later Google change", async () => {
	const { ctx, first, patch, google, control } = await setup(
		person(
			{ latin: "Taylor" },
			{
				contacts: [contact("mobile", "0912-111-222")],
				identities: [identity({ latin: "Studio" }, [{ latin: "Lead" }])],
				note: "Met at Expo",
			},
		),
	);
	const edit = editFromDetail(first);
	const mobile = edit.contacts[0];
	const title = edit.identities[0]?.titles[0];
	expect.assert(mobile && title);
	mobile.value = "0933-777-888";
	title.title.latin = "Director";
	edit.name.latin = "Taylor Wu";
	edit.familyName.latin = "Wu";
	edit.givenName.latin = "Taylor";
	edit.nickname = "Tay";
	edit.note = "Met at Expo 2026";
	await savePerson(ctx, first.id, { edit, baseUpdatedAt: first.updatedAt }, "owner");
	const fields = {
		names: [{ givenName: "Taylor", familyName: "Wu", displayName: "Taylor Wu" }],
		phoneNumbers: [
			{
				type: "Mobile",
				value: "+886933777888",
				formattedType: "Mobile",
				canonicalForm: "+886933777888",
				metadata: { primary: true },
			},
		],
		organizations: [{ name: "Studio", title: "Director" }],
		nicknames: [{ value: "Tay" }],
		biographies: [{ value: "Met at Expo 2026" }],
	};
	const { person: copy } = patch(fields);
	expect(await receive()).toMatchObject({ changed: 0 });
	expect(await send()).toMatchObject({ conflicts: 0, updated: 1 });
	expect(control.requests.some((r) => r.path.endsWith("batchUpdateContacts"))).toBe(false);
	const saved = JSON.parse((await links())[0]?.baseline_json ?? "{}");
	for (const [key, google] of Object.entries(fields))
		expect(saved[key]).toMatchObject({ google, updateTime: copy.metadata.sources[0]?.updateTime });
	google.ageToken((await state()).syncToken ?? "");
	expect(await receive()).toMatchObject({ changed: 0 });
	expect(await open()).toEqual([]);
	expect(await send()).toMatchObject({ unchanged: 1, skipped: 0 });
	patch({ emailAddresses: [{ type: "Work", value: "tay@example.com" }] });
	expect(await receive()).toMatchObject({ changed: 1 });
	const { action, payload } = await question();
	expect(action).toBe("google_update");
	expect(Object.keys(payload.received?.before ?? {})).toEqual(["emails"]);
	expect(Object.keys(payload.received?.after ?? {})).toEqual(["emails"]);
	expect(payload.received?.manual).toEqual([]);
});

it("closes a note matched by hand as reverted and keeps it closed after send and full read", async () => {
	const { ctx, first, patch, google } = await setup();
	patch({ biographies: [{ value: "Met at Expo" }] });
	expect(await receive()).toMatchObject({ changed: 1 });
	const { id, payload } = await question();
	expect(payload.received?.manual).toEqual(["notes"]);
	await savePerson(
		ctx,
		first.id,
		{
			edit: { ...editFromDetail(first), note: "Met at Expo" },
			baseUpdatedAt: first.updatedAt,
		},
		"owner",
	);
	google.ageToken((await state()).syncToken ?? "");
	expect(await receive()).toMatchObject({ changed: 0 });
	expect(await getReviewRow(ctx.db, id)).toMatchObject({
		status: "dismissed",
		resolution_json: JSON.stringify({ reason: "reverted" }),
	});
	expect(await send()).toMatchObject({ updated: 1, skipped: 0 });
	google.ageToken((await state()).syncToken ?? "");
	expect(await receive()).toMatchObject({ changed: 0 });
	expect(await open()).toEqual([]);
	expect(await send()).toMatchObject({ unchanged: 1, skipped: 0 });
});

it("holds a phone relabel and removal while only the Google addition needs review", async () => {
	const { ctx, first, patch, link } = await setup(
		person(
			{ latin: "Taylor" },
			{
				contacts: ["0912-111-222", "0911-555-666", "0922-333-444"].map((v) => contact("mobile", v)),
			},
		),
	);
	const edit = editFromDetail(first);
	const [relabel, matching] = edit.contacts;
	expect.assert(relabel && matching);
	relabel.label = "Desk";
	matching.value = "0933-777-888";
	edit.contacts.pop();
	await savePerson(ctx, first.id, { edit, baseUpdatedAt: first.updatedAt }, "owner");
	const prior = JSON.parse(link.baseline_json).phoneNumbers;
	const [old, , removed] = prior.google;
	const agreed = { type: "Mobile", value: "+886933777888" };
	const extra = { type: "Work", value: "+886955999111" };
	patch({ phoneNumbers: [old, agreed, removed, extra] });
	expect(await send()).toMatchObject({ updated: 0, conflicts: 1 });
	const saved = JSON.parse((await links())[0]?.baseline_json ?? "{}").phoneNumbers;
	expect(saved).toEqual(prior);
	expect(saved.updateTime).toBe(prior.updateTime);
	expect(await receive()).toMatchObject({ changed: 0 });
	const { payload } = await question();
	expect(payload.received?.before).toEqual({ phones: { entries: [] } });
	expect(payload.received?.after).toEqual({ phones: { entries: [], added: [extra] } });
	expect(payload.received?.manual).toEqual([]);
});

it("receives only the extra occurrence beside a matching phone edit", async () => {
	const { ctx, first, patch } = await setup(
		person({ latin: "Taylor" }, { contacts: [contact("mobile", "0912-111-222")] }),
	);
	const edit = editFromDetail(first);
	const mobile = edit.contacts[0];
	expect.assert(mobile);
	mobile.value = "0933-777-888";
	await savePerson(ctx, first.id, { edit, baseUpdatedAt: first.updatedAt }, "owner");
	const row = { type: "Mobile", value: "+886933777888" };
	patch({ phoneNumbers: [row, row] });
	expect(await receive()).toMatchObject({ changed: 1 });
	const { payload } = await question();
	expect(payload.received?.before).toEqual({ phones: { entries: [] } });
	expect(payload.received?.after).toEqual({ phones: { entries: [], added: [row] } });
	expect(payload.received?.manual).toEqual([]);
});

it("shows the last agreed job and proposes only the title when departments match", async () => {
	const { ctx, first, patch, control } = await setup(
		person(
			{ latin: "Taylor" },
			{ identities: [identity({ latin: "Studio" }, [{ latin: "Lead" }])] },
		),
	);
	const edit = editFromDetail(first);
	const role = edit.identities[0];
	expect.assert(role);
	role.department.latin = "Sales";
	await savePerson(ctx, first.id, { edit, baseUpdatedAt: first.updatedAt }, "owner");
	patch({ organizations: [{ name: "Studio", title: "Director", department: "Sales" }] });
	expect(await send()).toMatchObject({ conflicts: 1, updated: 0 });
	expect(control.requests.some((r) => r.path.endsWith("batchUpdateContacts"))).toBe(false);
	expect(await receive()).toMatchObject({ changed: 0 });
	const { payload } = await question();
	expect(payload.received?.before.organization).toEqual({
		entries: [{ name: "Studio", title: "Lead", department: "" }],
	});
	expect(payload.received?.after.organization).toEqual({
		entries: [{ name: "Studio", title: "Director", department: "Sales" }],
	});
	expect(payload.mine.organization?.entries).toEqual([{ name: "Studio", title: "Lead" }]);
});
