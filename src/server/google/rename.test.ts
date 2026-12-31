import { expect, it, vi } from "vitest";
import { googleFixture } from "../../../test/helpers/google.ts";
import { contact, person } from "../../../test/helpers/people.ts";
import { mergePeople, undoMergePeople } from "../domain/merge.ts";
import { savePerson } from "../domain/people.ts";
import { reviewPayload } from "../domain/review.ts";
import { answerReviewItem } from "../domain/review-actions.ts";
import { googleStatus, googleWorker, queueSend } from "./jobs.ts";
import { sendAgainGoogle } from "./sync.ts";

const fixture = googleFixture({ restoreMocks: true });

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

async function question<K extends "google_conflict" | "google_deleted" | "google_merged">(
	kind: K,
	personId?: string,
) {
	let query = fixture()
		.ctx.db.selectFrom("review_item")
		.selectAll()
		.where("status", "=", "open")
		.where("kind", "=", kind);
	if (personId) query = query.where("person_id", "=", personId);
	const row = await query.executeTakeFirstOrThrow();
	return { id: row.id, personId: row.person_id, payload: reviewPayload(row, kind) };
}

it("asks about a Google phone at the new name before sending local edits", async () => {
	const { google, ctx, personId, resourceName, original, editHere } = await setup();
	const name = google.rename(resourceName);
	google.edit(name, { phoneNumbers: [{ value: "555-0123" }] });
	await editHere();
	expect(await send()).toMatchObject({ updated: 0, conflicts: 1, failed: 0 });
	expect(await link(personId)).toEqual({ ...original, resource_name: name });
	const {
		id,
		payload: { hash, etag, resourceName: shown },
	} = await question("google_conflict", personId);
	expect(shown).toBe(name);
	await answerReviewItem(
		ctx,
		id,
		{ action: "google_conflict", decision: "keep_google", hash, etag },
		"owner",
	);
	expect(await send()).toMatchObject({ updated: 1, conflicts: 0, failed: 0 });
	expect(google.contacts.get(name)).toMatchObject({
		biographies: [{ value: "From here" }],
		phoneNumbers: [{ value: "555-0123" }],
	});
	const saved = await link(personId);
	expect(saved.resource_name).toBe(name);
	expect(JSON.parse(saved.baseline_json).phoneNumbers.google).toEqual([{ value: "555-0123" }]);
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
		await answerReviewItem(ctx, id, { action: "google_deleted", decision, ...payload }, "owner");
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
			const deferred = (await question("google_merged")).payload;
			expect(deferred.hash).not.toBe(payload.hash);
			expect(deferred).toMatchObject({
				linkedResourceName: extra,
				resourceName: extra,
				deferred: true,
			});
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
	expect((await question("google_conflict")).payload).toMatchObject({
		resourceName: name,
		deferred: true,
	});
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
		{ action: "google_deleted", decision: "stop", ...shared.payload },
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
	await answerReviewItem(
		ctx,
		id,
		{
			action: "google_deleted",
			decision: "recreate",
			...(await question("google_deleted")).payload,
		},
		"owner",
	);
	expect(await send()).toMatchObject({ created: 1, conflicts: 0 });
	expect(await other()).toEqual(kept);
});

it.each(["send", "answer"] as const)(
	"a plain missing-contact question breaks no tie when both contacts return as one (%s)",
	async (stage) => {
		const { ctx, google, personId, resourceName, other } = await setup(true);
		const alex = await other();
		const saved = google.contacts.get(resourceName);
		google.deleteContact(resourceName);
		expect(await send()).toMatchObject({ conflicts: 1 });
		const { id, payload } = await question("google_deleted", personId);
		expect(payload.mergedWith).toBeUndefined();
		// Google brings the contact back merged with the other person's contact under a
		// new name, so neither link names the destination and nobody may claim it.
		google.edit(resourceName, { ...saved });
		google.fold(resourceName, alex.resource_name);
		const name = google.rename(alex.resource_name);
		if (stage === "send") {
			expect(await send()).toMatchObject({ updated: 0, conflicts: 2 });
		} else {
			await expect(
				answerReviewItem(
					ctx,
					id,
					{ action: "google_deleted", decision: "recreate", resourceName },
					"owner",
				),
			).rejects.toMatchObject({ code: "conflict" });
		}
		expect((await question("google_deleted", personId)).payload.mergedWith).toEqual({
			personId: alex.person_id,
			resourceName: name,
		});
		expect((await question("google_deleted", alex.person_id)).payload.mergedWith).toEqual({
			personId,
			resourceName: name,
		});
		expect((await other()).resource_name).toBe(alex.resource_name);
		expect((await link(personId)).resource_name).toBe(resourceName);
	},
);

it("shared survivor renamed before the next send", async () => {
	const { google, personId, resourceName, other, editHere } = await setup(true);
	const kept = await other();
	google.fold(resourceName, kept.resource_name);
	await send();
	expect((await question("google_deleted")).personId).toBe(personId);
	const name = google.rename(kept.resource_name);
	const before = google.contacts.get(name);
	await editHere();
	const result = await send();
	expect.soft(google.contacts.get(name)?.biographies).toEqual(before?.biographies);
	expect.soft((await other()).resource_name).toBe(name);
	expect.soft((await link(personId)).resource_name).toBe(resourceName);
	expect.soft((await question("google_deleted")).personId).toBe(personId);
	expect(result).toMatchObject({ updated: 0, conflicts: 1 });
});

it("shared survivor renamed while answering recreate", async () => {
	const { ctx, google, personId, resourceName, other } = await setup(true);
	const kept = await other();
	google.fold(resourceName, kept.resource_name);
	await send();
	const { id, payload } = await question("google_deleted");
	const name = google.rename(kept.resource_name);
	await expect(
		answerReviewItem(
			ctx,
			id,
			{ action: "google_deleted", decision: "recreate", ...payload },
			"owner",
		),
	).rejects.toMatchObject({ code: "conflict" });
	expect((await link(personId)).resource_name).toBe(resourceName);
	expect((await other()).resource_name).toBe(name);
	const updated = await question("google_deleted");
	expect(updated.payload.mergedWith).toEqual({ personId: kept.person_id, resourceName: name });
	await answerReviewItem(
		ctx,
		id,
		{ action: "google_deleted", decision: "recreate", ...updated.payload },
		"owner",
	);
	expect(await send()).toMatchObject({ created: 1, conflicts: 0 });
});

it("failed write then missing again leaves an answerable deletion", async () => {
	const { ctx, google, control, personId, resourceName, editHere } = await setup();
	const saved = google.contacts.get(resourceName);
	google.deleteContact(resourceName);
	await send();
	const { id } = await question("google_deleted");
	google.edit(resourceName, { ...saved });
	const name = google.rename(resourceName);
	await editHere();
	control.enqueue({}, {}, {}, { status: 403 });
	expect(await send()).toMatchObject({ failed: 1, httpStatus: 403 });
	expect((await link(personId)).resource_name).toBe(name);
	expect((await googleStatus(ctx)).conflicts).toBe(0);
	google.deleteContact(name);
	expect(await send()).toMatchObject({ conflicts: 1 });
	const q = await question("google_deleted");
	expect.soft(q.payload.resourceName).toBe(name);
	await answerReviewItem(
		ctx,
		id,
		{ action: "google_deleted", decision: "recreate", resourceName: q.payload.resourceName },
		"owner",
	);
	expect(await send()).toMatchObject({ created: 1 });
});

it("rename between batchGet and DELETE must not orphan the extra", async () => {
	const { ctx, google, personId, resourceName, other } = await setup(true);
	const kept = await other();
	await mergePeople(ctx, kept.person_id, personId, "owner");
	await send();
	const { id, payload } = await question("google_merged");
	const initial = google.rename(resourceName);
	let latest = "";
	const real = globalThis.fetch;
	vi.spyOn(globalThis, "fetch").mockImplementation((url, init) => {
		if (init?.method === "DELETE" && String(url).includes(initial)) latest = google.rename(initial);
		return real(url, init);
	});
	await expect(
		answerReviewItem(
			ctx,
			id,
			{ action: "google_merged", decision: "delete", hash: payload.hash },
			"owner",
		),
	).rejects.toMatchObject({ code: "conflict" });
	expect(latest).not.toBe("");
	expect((await link(personId)).resource_name).toBe(latest);
	expect((await question("google_merged")).payload).toMatchObject({
		resourceName: latest,
		linkedResourceName: latest,
	});
	await undoMergePeople(ctx, personId, "owner");
	await send();
	expect(google.contacts.size).toBe(2);
});

async function thirdLink() {
	const third = await savePerson(
		fixture().ctx,
		null,
		{ edit: person({ latin: "Robin" }), baseUpdatedAt: null },
		"owner",
	);
	await send();
	return link(third.id);
}

it.each(["send", "answer"] as const)(
	"protects an unrelated active person's renamed contact during a merged %s",
	async (stage) => {
		const { ctx, google, personId, resourceName, other } = await setup(true);
		const kept = await other();
		const target = await thirdLink();
		await mergePeople(ctx, kept.person_id, personId, "owner");
		const fold = () => {
			google.fold(resourceName, target.resource_name);
			return google.rename(target.resource_name);
		};
		let name: string;
		if (stage === "send") {
			name = fold();
			await send();
		} else {
			await send();
			const { id, payload } = await question("google_merged");
			name = fold();
			await expect(
				answerReviewItem(
					ctx,
					id,
					{ action: "google_merged", decision: "delete", hash: payload.hash },
					"owner",
				),
			).rejects.toMatchObject({ code: "conflict" });
		}
		expect((await googleStatus(ctx)).conflicts).toBe(0);
		expect((await link(target.person_id)).resource_name).toBe(name);
		expect((await link(personId)).resource_name).toBe(resourceName);
		expect(google.contacts.has(name)).toBe(true);
	},
);

it.each(["active", "stopped"] as const)(
	"never deletes an extra contact that another person's %s link now returns",
	async (state) => {
		const { ctx, google, personId, resourceName, other } = await setup(true);
		const kept = await other();
		const target = await thirdLink();
		const saved = google.contacts.get(target.resource_name);
		if (state === "stopped") {
			google.deleteContact(target.resource_name);
			await send();
			const missing = await question("google_deleted", target.person_id);
			await answerReviewItem(
				ctx,
				missing.id,
				{ action: "google_deleted", decision: "stop", ...missing.payload },
				"owner",
			);
		}
		await mergePeople(ctx, kept.person_id, personId, "owner");
		await send();
		const { id, payload } = await question("google_merged");
		if (state === "stopped") google.edit(target.resource_name, { ...saved });
		// The extra contact keeps its name, so only reading the other links reveals the fold.
		google.fold(target.resource_name, resourceName);
		await expect(
			answerReviewItem(
				ctx,
				id,
				{ action: "google_merged", decision: "delete", hash: payload.hash },
				"owner",
			),
		).rejects.toMatchObject({ code: "conflict" });
		expect(google.contacts.has(resourceName)).toBe(true);
		expect(await link(target.person_id)).toMatchObject({
			resource_name: target.resource_name,
			deleted_in_google: state === "stopped" ? 1 : 0,
		});
	},
);

it("asks again without the other person when the shared contact is gone before the answer", async () => {
	const { ctx, google, personId, resourceName, other } = await setup(true);
	const kept = await other();
	google.fold(resourceName, kept.resource_name);
	await send();
	const { id, payload } = await question("google_deleted", personId);
	expect(payload.mergedWith).toEqual({
		personId: kept.person_id,
		resourceName: kept.resource_name,
	});
	google.deleteContact(kept.resource_name);
	await expect(
		answerReviewItem(ctx, id, { action: "google_deleted", decision: "stop", ...payload }, "owner"),
	).rejects.toMatchObject({ code: "conflict" });
	expect(await link(personId)).toMatchObject({ resource_name: resourceName, deleted_in_google: 0 });
	const again = await question("google_deleted", personId);
	expect(again.payload).toEqual({ resourceName });
	await answerReviewItem(
		ctx,
		again.id,
		{ action: "google_deleted", decision: "stop", ...again.payload },
		"owner",
	);
	expect(await link(personId)).toMatchObject({ resource_name: resourceName, deleted_in_google: 1 });
});

it("an expired send cannot follow a rename after undo returns the inherited link", async () => {
	const { ctx, google, personId, resourceName } = await setup();
	const kept = await savePerson(
		ctx,
		null,
		{ edit: person({ latin: "Alex" }, { note: "Only Alex" }), baseUpdatedAt: null },
		"owner",
	);
	await mergePeople(ctx, kept.id, personId, "owner");
	const name = google.rename(resourceName);
	const before = google.contacts.get(name);
	const real = globalThis.fetch;
	let undone = false;
	vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
		const response = await real(url, init);
		if (!undone && String(url).includes("batchGet")) {
			fixture().advance(46_000);
			await undoMergePeople(ctx, personId, "owner");
			undone = true;
		}
		return response;
	});
	const { id } = await queueSend(ctx);
	await ctx.db.updateTable("job").set({ max_attempts: 1 }).where("id", "=", id).execute();
	await googleWorker(ctx).idle();
	expect((await googleStatus(ctx)).last).toMatchObject({ reason: "google_busy" });
	expect(undone).toBe(true);
	expect((await link(personId)).resource_name).toBe(resourceName);
	const result = await send();
	expect((await link(personId)).resource_name).toBe(name);
	expect.soft(google.contacts.get(name)?.biographies).toEqual(before?.biographies);
	expect.soft(google.contacts.get(name)?.names).toEqual(before?.names);
	expect(result?.updated).toBe(0);
});

it("refuses a stale shared card when the other person or their resource changes", async () => {
	const { ctx, google, personId, resourceName, other } = await setup(true);
	const kept = await other();
	const third = await thirdLink();
	google.fold(resourceName, kept.resource_name);
	await send();
	const { id, payload } = await question("google_deleted");
	google.fold(kept.resource_name, third.resource_name);
	await send();
	const current = await question("google_deleted", personId);
	expect(current.payload.mergedWith?.personId).toBe(third.person_id);
	for (const mergedWith of [
		undefined,
		payload.mergedWith,
		{ personId: third.person_id, resourceName: kept.resource_name },
		{ personId: kept.person_id, resourceName: third.resource_name },
	]) {
		await expect(
			answerReviewItem(
				ctx,
				id,
				{ action: "google_deleted", decision: "recreate", resourceName, mergedWith },
				"owner",
			),
		).rejects.toMatchObject({ code: "conflict" });
	}
	expect(await send()).toMatchObject({ created: 0 });
});

it.each(["stop", "recreate"] as const)(
	"leaves both people for confirmation until %s resolves an unknown owner",
	async (decision) => {
		const { ctx, google, personId, resourceName, other, editHere } = await setup(true);
		const kept = await other();
		google.fold(resourceName, kept.resource_name);
		const name = google.rename(kept.resource_name);
		const before = google.contacts.get(name);
		await editHere();
		for (let i = 0; i < 2; i++) {
			expect(await send()).toMatchObject({ conflicts: 2, updated: 0 });
			expect((await link(personId)).resource_name).toBe(resourceName);
			expect(await other()).toEqual(kept);
			expect(google.contacts.get(name)).toEqual(before);
		}
		const card = await question("google_deleted", personId);
		expect(card.payload.mergedWith?.personId).toBe(kept.person_id);
		expect((await question("google_deleted", kept.person_id)).payload.mergedWith?.personId).toBe(
			personId,
		);
		await answerReviewItem(
			ctx,
			card.id,
			{ action: "google_deleted", decision, ...card.payload },
			"owner",
		);
		expect(await send()).toMatchObject({ conflicts: 0, created: decision === "stop" ? 0 : 1 });
		expect((await other()).resource_name).toBe(name);
		expect((await googleStatus(ctx)).conflicts).toBe(0);
	},
);

it("repairs an older deletion card whose resource differs from the link", async () => {
	const { ctx, resourceName, personId } = await missing();
	const name = `${resourceName}-new`;
	await ctx.db
		.updateTable("google_link")
		.set({ resource_name: name })
		.where("person_id", "=", personId)
		.execute();
	await send();
	expect((await question("google_deleted")).payload).toEqual({ resourceName: name });
});

it("checks other active links on a conflict answer and Send again after a fold and rename", async () => {
	const { ctx, google, personId, resourceName, other, editHere } = await setup(true);
	await editHere();
	google.edit(resourceName, { biographies: [{ value: "Google" }] });
	await send();
	const {
		id,
		payload: { hash, etag },
	} = await question("google_conflict");
	const kept = await other();
	google.fold(resourceName, kept.resource_name);
	const name = google.rename(kept.resource_name);
	await expect(
		answerReviewItem(
			ctx,
			id,
			{ action: "google_conflict", decision: "send_mine", hash, etag },
			"owner",
		),
	).rejects.toMatchObject({ code: "conflict" });
	const card = await question("google_deleted", personId);
	expect((await link(personId)).resource_name).toBe(resourceName);
	expect(await other()).toEqual(kept);
	await answerReviewItem(
		ctx,
		card.id,
		{ action: "google_deleted", decision: "stop", ...card.payload },
		"owner",
	);
	google.rename(name);
	await sendAgainGoogle(ctx, { personId, resourceName });
	expect((await link(personId)).resource_name).toBe(resourceName);
	expect((await question("google_deleted", personId)).payload.mergedWith?.personId).toBe(
		kept.person_id,
	);
});

it("suppresses deletion when an active link resolves to the extra contact's existing name", async () => {
	const { ctx, google, resourceName, personId, other } = await setup(true);
	const kept = await other();
	const third = await thirdLink();
	await mergePeople(ctx, kept.person_id, personId, "owner");
	await send();
	const { id, payload } = await question("google_merged");
	google.deleteContact(third.resource_name);
	await send();
	const missingThird = await question("google_deleted", third.person_id);
	google.edit(third.resource_name, {});
	google.fold(third.resource_name, resourceName);
	await expect(
		answerReviewItem(
			ctx,
			missingThird.id,
			{ action: "google_deleted", decision: "recreate", ...missingThird.payload },
			"owner",
		),
	).rejects.toMatchObject({ code: "conflict" });
	expect((await googleStatus(ctx)).conflicts).toBe(1);
	expect((await question("google_deleted", third.person_id)).payload.mergedWith).toEqual({
		personId,
		resourceName,
	});
	await expect(
		answerReviewItem(
			ctx,
			id,
			{ action: "google_merged", decision: "delete", hash: payload.hash },
			"owner",
		),
	).rejects.toMatchObject({ code: "conflict" });
	expect(google.contacts.has(resourceName)).toBe(true);
	expect((await googleStatus(ctx)).conflicts).toBe(1);
});

it("keeps the rename but drops a pending edit when a merge transfers the link", async () => {
	const { ctx, google, resourceName, personId, editHere } = await setup();
	await editHere();
	const name = google.rename(resourceName);
	const before = google.contacts.get(name);
	const real = globalThis.fetch;
	let keptId = "";
	vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
		const response = await real(url, init);
		if (!keptId && String(url).includes("batchGet")) {
			const kept = await savePerson(
				ctx,
				null,
				{ edit: person({ latin: "Alex" }), baseUpdatedAt: null },
				"owner",
			);
			keptId = kept.id;
			await mergePeople(ctx, keptId, personId, "owner");
		}
		return response;
	});
	expect(await send()).toMatchObject({ updated: 0, skipped: 1, failed: 0 });
	expect((await link(keptId)).resource_name).toBe(name);
	expect(google.contacts.get(name)).toEqual(before);
});
