import { expect, it, vi } from "vitest";
import { googleFixture } from "../../../test/helpers/google.ts";
import { person } from "../../../test/helpers/people.ts";
import type { GOOGLE_REVIEW_KINDS } from "../../shared/vocab.ts";
import { googleStatus, googleWorker, queueSend } from "../google/jobs.ts";
import { sendAgainGoogle, startOverGoogle } from "../google/sync.ts";
import { googleDeleteKey, mergePeople, undoMergePeople } from "./merge.ts";
import { savePerson } from "./people.ts";
import { getReviewRow, reviewPayload } from "./review.ts";
import { answerReviewItem } from "./review-actions.ts";
import { readSetting, writeSetting } from "./settings.ts";

const fixture = googleFixture({ restoreMocks: true });

async function add(latin: string) {
	return (
		await savePerson(fixture().ctx, null, { edit: person({ latin }), baseUpdatedAt: null }, "owner")
	).id;
}

async function send() {
	const { ctx } = fixture();
	const job = await queueSend(ctx);
	await googleWorker(ctx).idle();
	const { last } = await googleStatus(ctx);
	expect(last).toMatchObject({ jobId: job.id, failed: 0, error: null });
	return last;
}

function link(id: string) {
	return fixture()
		.ctx.db.selectFrom("google_link")
		.selectAll()
		.where("person_id", "=", id)
		.executeTakeFirstOrThrow();
}

async function question<K extends (typeof GOOGLE_REVIEW_KINDS)[number]>(kind: K) {
	const row = await fixture()
		.ctx.db.selectFrom("review_item")
		.selectAll()
		.where("kind", "=", kind)
		.where("status", "=", "open")
		.executeTakeFirstOrThrow();
	return { row, payload: reviewPayload(row, kind) };
}

async function setup(inherit = false) {
	const { ctx, connect, control } = fixture();
	await connect();
	const source = await add("Taylor");
	const target = inherit ? null : await add("Alex");
	await send();
	const original = await link(source);
	const kept = target ?? (await add("Alex"));
	const merge = () => mergePeople(ctx, kept, source, "owner");
	const undo = () => undoMergePeople(ctx, source, "owner");
	async function missing(decision?: "stop" | "recreate") {
		control.google.deleteContact(original.resource_name);
		await send();
		const { row, payload } = await question("google_deleted");
		if (decision)
			await answerReviewItem(
				ctx,
				row.id,
				{ action: "google_deleted", decision, ...payload },
				"owner",
			);
		return row;
	}
	return { ctx, control, kept, source, original, merge, undo, missing };
}

it.each([false, true])(
	"keeps a stopped link through a send and undo (inherited %s)",
	async (inherit) => {
		const { ctx, source, kept, control, missing, undo, original } = await setup();
		await missing("stop");
		const stopped = await link(source);
		expect(stopped.deleted_in_google).toBe(1);
		const target = inherit ? await add("Unlinked") : kept;
		const record = await mergePeople(ctx, target, source, "owner");
		expect(!!record.inheritedStoppedGoogleLink).toBe(inherit);
		await send();
		expect((await googleStatus(ctx)).conflicts).toBe(0);
		await undo();
		expect(await link(source)).toEqual(stopped);
		expect(await send()).toMatchObject({ skipped: 1, created: inherit ? 1 : 0 });
		expect(control.google.contacts.size).toBe(inherit ? 2 : 1);
		await sendAgainGoogle(ctx, { personId: source, resourceName: original.resource_name });
		expect(await send()).toMatchObject({ created: 1 });
	},
);

it("keeps a replacement link with its creator and asks before recreating the restored contact", async () => {
	const { source, kept, control, original, merge, missing, undo } = await setup(true);
	await merge();
	await missing("recreate");
	await send();
	const replacement = await link(kept);
	expect(replacement.resource_name).not.toBe(original.resource_name);
	await undo();
	expect(await link(kept)).toEqual(replacement);
	expect(await link(source)).toEqual(original);
	expect(await send()).toMatchObject({ created: 0, updated: 0, conflicts: 1 });
	expect((await question("google_deleted")).row.person_id).toBe(source);
	expect(control.google.contacts.size).toBe(1);
});

it("retains the old hand-back behavior for a boolean-only merge record", async () => {
	const { ctx, source, kept, merge, missing, undo } = await setup(true);
	const { mergeId, ...record } = await merge();
	delete record.googleLinkBeforeMerge;
	delete record.googleLinkAccount;
	await ctx.db
		.updateTable("change_log")
		.set({ after_json: JSON.stringify(record) })
		.where("group_id", "=", mergeId)
		.where("entity_type", "=", "merge")
		.execute();
	await missing("recreate");
	await send();
	const replacement = await link(kept);
	await undo();
	expect(await link(source)).toEqual({ ...replacement, person_id: source });
});

it("does not return a forgotten link after starting over with another account", async () => {
	const { ctx, merge, undo, control } = await setup(true);
	await merge();
	const auth = await readSetting(ctx.db, "googleAuth");
	const email = "new@example.com";
	await writeSetting(ctx.db, ctx.now().toISOString(), "googleAuth", { ...auth, email });
	await startOverGoogle(ctx, { email, linkEmail: control.google.email });
	await undo();
	expect(await ctx.db.selectFrom("google_link").selectAll().execute()).toEqual([]);
});

async function deletion() {
	const pair = await setup();
	const { mergeId } = await pair.merge();
	await send();
	const { row, payload } = await question("google_merged");
	const answer = () =>
		fixture().client.request(`/api/review/${row.id}/answer`, {
			method: "POST",
			body: JSON.stringify({ action: "google_merged", decision: "delete", hash: payload.hash }),
		});
	return { ...pair, mergeId, row, answer };
}

it("refuses HTTP undo during DELETE, then reports and logs the deletion", async () => {
	const { source, mergeId, ctx, row, control, answer, undo } = await deletion();
	const real = globalThis.fetch;
	let response: Response | undefined;
	vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
		if (init?.method === "DELETE") {
			response = await fixture().client.request(`/api/people/${source}/unmerge`, {
				method: "POST",
				body: JSON.stringify({ mergeId }),
			});
		}
		return real(url, init);
	});
	const result = await answer();
	expect(response?.status).toBe(409);
	expect(await response?.json()).toMatchObject({
		error: { code: "conflict", details: { reason: "google_delete_in_progress" } },
	});
	expect(result.status).toBe(200);
	expect(control.google.contacts.size).toBe(1);
	expect((await getReviewRow(ctx.db, row.id)).status).toBe("resolved");
	expect(
		await ctx.db
			.selectFrom("change_log")
			.select("entity_id")
			.where("action", "=", "google_contact_deleted")
			.execute(),
	).toEqual([{ entity_id: source }]);
	expect(await undo()).toMatchObject({ googleContactDeleted: true });
});

it("lets undo recover a crashed DELETE and asks about the missing contact on the next send", async () => {
	const { ctx, source, original, control, undo, answer } = await deletion();
	await ctx.db
		.insertInto("auth_secret")
		.values({
			key: googleDeleteKey(source),
			value_json: "interrupted",
			updated_at: ctx.now().toISOString(),
		})
		.execute();
	fixture().advance(50_000);
	expect((await answer()).status).toBe(503);
	expect(control.google.contacts.has(original.resource_name)).toBe(true);
	control.google.deleteContact(original.resource_name);
	await expect(undo()).rejects.toMatchObject({ details: { reason: "google_delete_in_progress" } });
	fixture().advance(120_000);
	await undo();
	expect(await link(source)).toEqual(original);
	expect(await send()).toMatchObject({ created: 0, conflicts: 1 });
	expect((await question("google_deleted")).row.person_id).toBe(source);
});

it("renews the reservation when DELETE needs a new access token", async () => {
	const { control, answer, undo } = await deletion();
	control.enqueue({}, {}, { status: 401 });
	const real = globalThis.fetch;
	let attempts = 0;
	vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
		if (init?.method === "DELETE") {
			if (++attempts === 1) fixture().advance(120_000);
			else
				await expect(undo()).rejects.toMatchObject({
					details: { reason: "google_delete_in_progress" },
				});
		}
		return real(url, init);
	});
	expect((await answer()).status).toBe(200);
	expect(attempts).toBe(2);
	expect(await undo()).toMatchObject({ googleContactDeleted: true });
});

it("settles a late DELETE by resource even after the reservation expires and the merge is undone", async () => {
	const { answer, undo, ctx, row } = await deletion();
	const real = globalThis.fetch;
	vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
		if (init?.method === "DELETE") {
			fixture().advance(120_000);
			await undo();
		}
		return real(url, init);
	});
	expect((await answer()).status).toBe(200);
	expect((await getReviewRow(ctx.db, row.id)).status).toBe("resolved");
	expect(await ctx.db.selectFrom("google_link").selectAll().execute()).toHaveLength(1);
});

it.each(["refusal", "transport error"])(
	"releases a failed DELETE (%s) for immediate undo",
	async (failure) => {
		const { answer, undo, ctx, control, row, original, source } = await deletion();
		if (failure === "refusal") control.enqueue({}, {}, { status: 403 });
		else {
			const real = globalThis.fetch;
			vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
				if (init?.method === "DELETE") throw new TypeError("Connection lost");
				return real(url, init);
			});
		}
		expect((await answer()).ok).toBe(false);
		expect(await getReviewRow(ctx.db, row.id)).toEqual(row);
		await undo();
		expect(await link(source)).toEqual(original);
	},
);

it("restores deferred conflict and earlier merge questions on immediate undo", async () => {
	const { ctx, source, original, control, merge, undo } = await setup();
	const extra = await add("Sam");
	await send();
	await mergePeople(ctx, source, extra, "owner");
	control.google.edit(original.resource_name, { biographies: [{ value: "there" }] });
	await ctx.db.updateTable("person").set({ note: "here" }).where("id", "=", source).execute();
	await send();
	const merged = await question("google_merged");
	const conflict = await question("google_conflict");
	await answerReviewItem(
		ctx,
		merged.row.id,
		{ action: "google_merged", decision: "later", hash: merged.payload.hash },
		"owner",
	);
	await answerReviewItem(
		ctx,
		conflict.row.id,
		{
			action: "google_conflict",
			decision: "later",
			hash: conflict.payload.hash,
			etag: conflict.payload.etag,
		},
		"owner",
	);
	await merge();
	await undo();
	for (const { row } of [merged, conflict]) {
		const restored = await getReviewRow(ctx.db, row.id);
		expect(restored).toMatchObject({
			person_id: source,
			status: "open",
			resolution_json: null,
			resolved_at: null,
		});
		expect(JSON.parse(restored.payload_json).deferred).toBe(true);
	}
	expect(await send()).toMatchObject({ skipped: 1 });
});

it("restores an unanswered deletion question with the inherited link", async () => {
	const { ctx, source, missing } = await setup();
	const row = await missing();
	await mergePeople(ctx, await add("Unlinked"), source, "owner");
	await undoMergePeople(ctx, source, "owner");
	expect(await getReviewRow(ctx.db, row.id)).toEqual(row);
});

it("does not reopen a question answered for the inherited contact", async () => {
	const { ctx, source, missing } = await setup();
	const old = await missing();
	await mergePeople(ctx, await add("Unlinked"), source, "owner");
	await send();
	const { row, payload } = await question("google_deleted");
	await answerReviewItem(
		ctx,
		row.id,
		{ action: "google_deleted", decision: "stop", ...payload },
		"owner",
	);
	await undoMergePeople(ctx, source, "owner");
	expect((await getReviewRow(ctx.db, old.id)).status).toBe("dismissed");
	expect((await link(source)).deleted_in_google).toBe(1);
});

it("leaves a stale deletion question closed after the inherited contact returns and changes", async () => {
	const { ctx, source, original, control, missing } = await setup();
	const row = await missing();
	await mergePeople(ctx, await add("Unlinked"), source, "owner");
	control.google.edit(original.resource_name, {});
	await send();
	await undoMergePeople(ctx, source, "owner");
	expect((await getReviewRow(ctx.db, row.id)).status).toBe("dismissed");
});
