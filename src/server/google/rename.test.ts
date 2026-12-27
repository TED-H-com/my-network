import { expect, it } from "vitest";
import { googleFixture } from "../../../test/helpers/google.ts";
import { contact, person } from "../../../test/helpers/people.ts";
import { mergePeople } from "../domain/merge.ts";
import { savePerson } from "../domain/people.ts";
import { reviewPayload } from "../domain/review.ts";
import { answerReviewItem } from "../domain/review-actions.ts";
import { googleStatus, googleWorker, queueSend } from "./jobs.ts";
import { sendAgainGoogle } from "./sync.ts";

const fixture = googleFixture();

async function send() {
	const { ctx } = fixture();
	const job = await queueSend(ctx);
	await googleWorker(ctx).idle();
	const { last } = await googleStatus(ctx);
	expect(last?.jobId).toBe(job.id);
	return last;
}

function link(personId: string) {
	return fixture()
		.ctx.db.selectFrom("google_link")
		.selectAll()
		.where("person_id", "=", personId)
		.executeTakeFirstOrThrow();
}

async function setup(pair = false) {
	const { ctx, connect, control } = fixture();
	const api = await connect();
	async function add(latin: string) {
		const edit = person({ latin }, { contacts: [contact("phone", "555-0199")] });
		return (await savePerson(ctx, null, { edit, baseUpdatedAt: null }, "owner")).id;
	}
	const personId = await add("Taylor");
	const otherId = pair ? await add("Alex") : null;
	expect(await send()).toMatchObject({ created: pair ? 2 : 1 });
	const original = await link(personId);
	const resourceName = original.resource_name;
	const other = async () => {
		if (!otherId) throw new Error("Expected a second person");
		return link(otherId);
	};
	const editHere = () =>
		ctx.db.updateTable("person").set({ note: "From here" }).where("id", "=", personId).execute();
	return {
		ctx,
		control,
		api,
		google: control.google,
		personId,
		resourceName,
		original,
		other,
		editHere,
	};
}

async function question<K extends "google_conflict" | "google_deleted" | "google_merged">(kind: K) {
	const row = await fixture()
		.ctx.db.selectFrom("review_item")
		.selectAll()
		.where("status", "=", "open")
		.where("kind", "=", kind)
		.executeTakeFirstOrThrow();
	return { id: row.id, personId: row.person_id, payload: reviewPayload(row, kind) };
}

it("sends local edits to the new name and preserves the Google-only phone and its baseline", async () => {
	const { google, ctx, personId, resourceName, original, editHere } = await setup();
	const name = google.rename(resourceName);
	google.edit(name, { phoneNumbers: [{ value: "555-0123" }] });
	await editHere();
	expect(await send()).toMatchObject({ updated: 1, conflicts: 0, failed: 0 });
	expect(google.contacts.get(name)).toMatchObject({
		biographies: [{ value: "From here" }],
		phoneNumbers: [{ value: "555-0123" }],
	});
	const saved = await link(personId);
	expect(saved.resource_name).toBe(name);
	expect(JSON.parse(saved.baseline_json).phoneNumbers).toEqual(
		JSON.parse(original.baseline_json).phoneNumbers,
	);
	expect(JSON.parse(saved.baseline_json).phoneNumbers).toBeDefined();
	expect((await googleStatus(ctx)).conflicts).toBe(0);
	expect(await send()).toMatchObject({ unchanged: 1, conflicts: 0 });
});

it("moves an unchanged link and rejects mutations using the old name", async () => {
	const { api, google, personId, resourceName, original } = await setup();
	const name = google.rename(resourceName);
	const remote = await api.lookup(resourceName);
	if (!remote) throw new Error("Expected renamed contact");
	expect(remote.resourceName).toBe(name);
	await expect(
		api.update([{ remote: { ...remote, resourceName }, fields: {} }]),
	).rejects.toMatchObject({ details: { status: 404 } });
	await expect(api.deleteContact(resourceName)).rejects.toMatchObject({ details: { status: 404 } });
	expect(await send()).toMatchObject({ unchanged: 1, conflicts: 0 });
	expect(await link(personId)).toEqual({ ...original, resource_name: name });
	google.rename(name, resourceName);
	expect(await send()).toMatchObject({ unchanged: 1, conflicts: 0 });
	expect(await link(personId)).toEqual(original);
	expect(() => google.rename(name)).toThrow("Invalid contact rename");
	expect(() => google.fold(resourceName, name)).toThrow("Invalid contact fold");
});

it("refreshes an open conflict on rename and accepts only the refreshed answer", async () => {
	const { ctx, google, resourceName, personId, editHere } = await setup();
	await editHere();
	google.edit(resourceName, { biographies: [{ value: "From Google" }] });
	expect(await send()).toMatchObject({ conflicts: 1 });
	const first = await question("google_conflict");
	const name = google.rename(resourceName);
	const answer = ({ id, payload: { hash, etag } }: typeof first) =>
		answerReviewItem(
			ctx,
			id,
			{ action: "google_conflict", decision: "send_mine", hash, etag },
			"owner",
		);
	await expect(answer(first)).rejects.toMatchObject({ code: "conflict" });
	expect((await link(personId)).resource_name).toBe(name);
	const refreshed = await question("google_conflict");
	expect(refreshed.payload.resourceName).toBe(name);
	await expect(answer(first)).rejects.toMatchObject({ code: "conflict" });
	expect(google.contacts.get(name)?.biographies).toMatchObject([{ value: "From Google" }]);
	await answer(refreshed);
	expect(google.contacts.get(name)?.biographies).toMatchObject([{ value: "From here" }]);
	expect(await send()).toMatchObject({ unchanged: 1, conflicts: 0 });
});

async function missing() {
	const state = await setup();
	const { google, ctx, resourceName } = state;
	const saved = google.contacts.get(resourceName);
	google.deleteContact(resourceName);
	expect(await send()).toMatchObject({ conflicts: 1 });
	const { id } = await question("google_deleted");
	const answer = (decision: "stop" | "recreate") =>
		answerReviewItem(ctx, id, { action: "google_deleted", resourceName, decision }, "owner");
	function restore() {
		google.edit(resourceName, { ...saved });
		return google.rename(resourceName);
	}
	return { ...state, answer, restore };
}

it.each(["stop", "recreate"] as const)(
	"moves a restored link instead of applying a stale %s answer",
	async (decision) => {
		const { ctx, personId, original, answer, restore } = await missing();
		const name = restore();
		await expect(answer(decision)).rejects.toMatchObject({ code: "conflict" });
		expect(await link(personId)).toEqual({ ...original, resource_name: name });
		expect((await googleStatus(ctx)).conflicts).toBe(0);
		expect(await send()).toMatchObject({ unchanged: 1, created: 0, conflicts: 0 });
	},
);

it("moves a stopped link on Send again and leaves previews read-only", async () => {
	const { ctx, personId, resourceName, original, answer, restore } = await missing();
	await answer("stop");
	const name = restore();
	await sendAgainGoogle(ctx, { personId, resourceName, preview: true });
	expect((await link(personId)).resource_name).toBe(resourceName);
	await sendAgainGoogle(ctx, { personId, resourceName, expected: "resume" });
	expect(await link(personId)).toEqual({ ...original, resource_name: name });
});

it("matches unordered names without a request key and refuses unattributed lookups", async () => {
	const { api, google, control, resourceName, other } = await setup(true);
	const second = (await other()).resource_name;
	await api.authenticate();
	control.enqueue({
		value: {
			responses: [second, resourceName].map((key) => ({ person: google.contacts.get(key) })),
		},
	});
	const result = await api.get([resourceName, second]);
	expect(result.get(resourceName)?.resourceName).toBe(resourceName);
	expect(result.get(second)?.resourceName).toBe(second);
	for (const response of [{ status: { code: 5 } }, { person: google.contacts.get(second) }]) {
		control.enqueue({ value: { responses: [response] } });
		await expect(api.lookup(resourceName)).rejects.toMatchObject({
			details: { reason: "malformed" },
		});
	}
});

it("rejects incomplete, unrequested, duplicate and unsuccessful batch results without changing links", async () => {
	const { control, google, original, resourceName, other, personId, ctx } = await setup(true);
	const second = await other();
	const name = google.rename(resourceName);
	const first = { requestedResourceName: resourceName, person: google.contacts.get(name) };
	const valid = {
		requestedResourceName: second.resource_name,
		person: google.contacts.get(second.resource_name),
	};
	for (const responses of [
		[first],
		[first, { ...valid, requestedResourceName: "people/unknown" }],
		[first, first],
		[first, { requestedResourceName: second.resource_name, status: { code: 7 } }],
		[first, { ...valid, status: { code: 7 } }],
		[first, { status: { code: 5 } }],
		[first, { person: first.person }],
	]) {
		control.enqueue({}, {}, { value: { responses } });
		expect(await send()).toMatchObject({ error: "upstream_failed", failed: 2 });
		expect(await link(personId)).toEqual(original);
		expect(await other()).toEqual(second);
		expect((await googleStatus(ctx)).conflicts).toBe(0);
	}
});

it.each(["stop", "recreate"] as const)(
	"offers %s when another person already owns the returned contact",
	async (decision) => {
		const { ctx, google, resourceName, personId, original, other, editHere } = await setup(true);
		const kept = await other();
		const survivor = google.contacts.get(kept.resource_name);
		google.fold(resourceName, kept.resource_name);
		await editHere();
		expect(await send()).toMatchObject({ conflicts: 1, unchanged: 1, updated: 0 });
		expect(await link(personId)).toEqual(original);
		const { id, payload } = await question("google_deleted");
		expect(payload).toEqual({
			resourceName,
			mergedWith: { personId: kept.person_id, resourceName: kept.resource_name },
		});
		await answerReviewItem(ctx, id, { action: "google_deleted", decision, resourceName }, "owner");
		expect(google.contacts.size).toBe(1);
		const stop = decision === "stop";
		expect(await send()).toMatchObject({
			skipped: stop ? 1 : 0,
			created: stop ? 0 : 1,
			conflicts: 0,
		});
		expect(await send()).toMatchObject({ created: 0, conflicts: 0 });
		expect(google.contacts.size).toBe(stop ? 1 : 2);
		expect(await other()).toEqual(kept);
		expect(google.contacts.get(kept.resource_name)).toEqual(survivor);
		if (stop) expect(await link(personId)).toEqual({ ...original, deleted_in_google: 1 });
		else
			expect(google.contacts.get((await link(personId)).resource_name)?.biographies).toMatchObject([
				{ value: "From here" },
			]);
	},
);

it.each(["delete", "keep", "later"] as const)(
	"follows renamed extra and kept contacts on a merge answer of %s",
	async (decision) => {
		const { ctx, google, resourceName, personId, other } = await setup(true);
		const kept = await other();
		await mergePeople(ctx, kept.person_id, personId, "owner");
		const initial = google.rename(resourceName);
		await send();
		expect((await link(personId)).resource_name).toBe(initial);
		const { id, payload } = await question("google_merged");
		expect(payload.linkedResourceName).toBe(initial);
		const extra = google.rename(initial);
		const main = google.rename(kept.resource_name);
		await answerReviewItem(
			ctx,
			id,
			{ action: "google_merged", decision, hash: payload.hash },
			"owner",
		);
		expect((await other()).resource_name).toBe(main);
		expect(google.contacts.has(main)).toBe(true);
		expect(google.contacts.has(extra)).toBe(decision !== "delete");
		if (decision !== "delete")
			expect(await link(personId)).toMatchObject({
				resource_name: extra,
				keep_after_merge: decision === "keep" ? 1 : 0,
			});
		if (decision === "later") {
			const next = google.rename(extra);
			await send();
			const refreshed = await question("google_merged");
			expect(refreshed.payload).toMatchObject({
				linkedResourceName: next,
				resourceName: next,
				deferred: true,
			});
			await answerReviewItem(
				ctx,
				id,
				{ action: "google_merged", decision: "keep", hash: refreshed.payload.hash },
				"owner",
			);
		}
		expect((await googleStatus(ctx)).conflicts).toBe(0);
	},
);

it("rechecks a deferred conflict after a send has moved the link", async () => {
	const { ctx, google, resourceName, personId, editHere } = await setup();
	await editHere();
	google.edit(resourceName, { biographies: [{ value: "From Google" }] });
	await send();
	const { id, payload } = await question("google_conflict");
	const choose = ({ hash, etag }: typeof payload, decision: "later" | "keep_google") =>
		answerReviewItem(ctx, id, { action: "google_conflict", decision, hash, etag }, "owner");
	await choose(payload, "later");
	const name = google.rename(resourceName);
	expect(await send()).toMatchObject({ skipped: 1 });
	expect((await link(personId)).resource_name).toBe(name);
	await expect(choose(payload, "keep_google")).rejects.toMatchObject({ code: "conflict" });
	const refreshed = await question("google_conflict");
	expect(refreshed.payload.resourceName).toBe(name);
	await choose(refreshed.payload, "keep_google");
	expect(await send()).toMatchObject({ unchanged: 1, conflicts: 0 });
});

it("replaces a conflict with the other person's contact and rechecks it on Send again", async () => {
	const { ctx, google, resourceName, personId, other, editHere } = await setup(true);
	await editHere();
	google.edit(resourceName, { biographies: [{ value: "From Google" }] });
	await send();
	const {
		id,
		payload: { hash, etag },
	} = await question("google_conflict");
	const kept = await other();
	const before = await link(personId);
	google.fold(resourceName, kept.resource_name);
	await expect(
		answerReviewItem(
			ctx,
			id,
			{ action: "google_conflict", decision: "send_mine", hash, etag },
			"owner",
		),
	).rejects.toMatchObject({ code: "conflict" });
	expect(await link(personId)).toEqual(before);
	const shared = await question("google_deleted");
	expect(shared.payload.mergedWith?.personId).toBe(kept.person_id);
	await answerReviewItem(
		ctx,
		shared.id,
		{ action: "google_deleted", decision: "stop", resourceName },
		"owner",
	);
	await sendAgainGoogle(ctx, { personId, resourceName });
	expect(await question("google_deleted")).toEqual(shared);
	expect(await other()).toEqual(kept);
	google.deleteContact(kept.resource_name);
	await send();
	const changed = await ctx.db
		.selectFrom("review_item")
		.selectAll()
		.where("id", "=", shared.id)
		.executeTakeFirstOrThrow();
	expect(reviewPayload(changed, "google_deleted")).toEqual({ resourceName });
});

it("refreshes a missing-contact question when the name starts returning another person's contact", async () => {
	const { ctx, google, resourceName, other } = await setup(true);
	const kept = await other();
	google.deleteContact(resourceName);
	await send();
	const { id } = await question("google_deleted");
	google.edit(resourceName, {});
	google.fold(resourceName, kept.resource_name);
	const recreate = () =>
		answerReviewItem(
			ctx,
			id,
			{ action: "google_deleted", decision: "recreate", resourceName },
			"owner",
		);
	await expect(recreate()).rejects.toMatchObject({ code: "conflict" });
	expect((await question("google_deleted")).payload.mergedWith?.personId).toBe(kept.person_id);
	await recreate();
	expect(await send()).toMatchObject({ created: 1, conflicts: 0 });
	expect(await other()).toEqual(kept);
});
