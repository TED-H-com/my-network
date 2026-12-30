import { createWriteStream } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { googleFixture } from "../../../test/helpers/google.ts";
import { person } from "../../../test/helpers/people.ts";
import { createTestRuntime, openSecondDatabase } from "../../../test/helpers/runtime.ts";
import type { GOOGLE_REVIEW_KINDS } from "../../shared/vocab.ts";
import { requireEmpty } from "../backup/restore.ts";
import { googleStatus, googleWorker, queueSend } from "../google/jobs.ts";
import * as lease from "../google/lease.ts";
import * as links from "../google/links.ts";
import { sendAgainGoogle, startOverGoogle } from "../google/sync.ts";
import { restoreInstallationBackup, writeInstallationBackup } from "./backup.ts";
import { deletePerson } from "./lifecycle.ts";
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
	async function missing(decision?: "stop" | "recreate", resourceName = original.resource_name) {
		control.google.deleteContact(resourceName);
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

it("refuses DELETE if undo wins between the Google lookup and reservation", async () => {
	const { ctx, source, original, control, answer, undo } = await deletion();
	// Let the first plan identify an extra before undo makes it an active contact.
	const plan = links.planGoogleLinks;
	vi.spyOn(links, "planGoogleLinks").mockImplementationOnce(async (...args) => {
		const initial = await plan(...args);
		fixture().advance(46_000);
		await undo();
		return initial;
	});
	const result = await answer();
	expect({
		status: result.status,
		sentDelete: control.requests.some((r) => r.method === "DELETE"),
		present: control.google.contacts.has(original.resource_name),
	}).toEqual({ status: 503, sentDelete: false, present: true });
	expect(await result.json()).toMatchObject({
		error: { code: "busy", details: { reason: "google_busy" } },
	});
	expect(await link(source)).toEqual(original);
	expect(
		await ctx.db
			.selectFrom("person")
			.select(["status", "merged_into"])
			.where("id", "=", source)
			.executeTakeFirstOrThrow(),
	).toEqual({ status: "active", merged_into: null });
});

it("rejects a second answer before taking the Google lease during DELETE", async () => {
	const { ctx, row, answer } = await deletion();
	const { hash } = reviewPayload(row, "google_merged");
	const real = globalThis.fetch;
	let secondError: unknown;
	vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
		if (init?.method === "DELETE") {
			vi.spyOn(lease, "exclusiveGoogle").mockRejectedValueOnce(new Error("lease reached"));
			await answerReviewItem(
				ctx,
				row.id,
				{ action: "google_merged", decision: "keep", hash },
				"owner",
			).catch((error) => {
				secondError = error;
			});
		}
		return real(url, init);
	});
	expect((await answer()).status).toBe(200);
	expect(secondError).toMatchObject({
		code: "conflict",
		details: { reason: "google_delete_in_progress" },
	});
	expect(lease.exclusiveGoogle).not.toHaveBeenCalled();
});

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
	expect((await answer()).status).toBe(409);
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

it("settles a late DELETE by resource without rewriting the question dismissed by undo", async () => {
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
	expect(await getReviewRow(ctx.db, row.id)).toMatchObject({
		status: "dismissed",
		resolution_json: JSON.stringify({ reason: "unmerge" }),
	});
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

async function choose(id: string, decision: "keep" | "delete" | "later" | "keep_google" | "stop") {
	const { ctx, client } = fixture();
	const row = await getReviewRow(ctx.db, id);
	const { hash, etag, resourceName, mergedWith } = JSON.parse(row.payload_json);
	return client.request(`/api/review/${id}/answer`, {
		method: "POST",
		body: JSON.stringify({ action: row.kind, decision, hash, etag, resourceName, mergedWith }),
	});
}
async function conflict() {
	const pair = await setup();
	pair.control.google.edit(pair.original.resource_name, { biographies: [{ value: "there" }] });
	await pair.ctx.db
		.updateTable("person")
		.set({ note: "here" })
		.where("id", "=", pair.source)
		.execute();
	await send();
	const { row } = await question("google_conflict");
	expect((await choose(row.id, "later")).status).toBe(200);
	return { ...pair, id: row.id };
}
it("answers a restored conflict on the first attempt", async () => {
	const { ctx, merge, undo, id } = await conflict();
	const previous = reviewPayload(await getReviewRow(ctx.db, id), "google_conflict");
	await merge();
	await ctx.db
		.updateTable("review_item")
		.set({ payload_json: JSON.stringify({ ...previous, deferred: false }) })
		.where("id", "=", id)
		.execute();
	await undo();
	const before = await getReviewRow(ctx.db, id);
	expect(before.status).toBe("open");
	expect(reviewPayload(before, "google_conflict").deferred).toBe(true);
	expect(reviewPayload(before, "google_conflict").hash).not.toBe(previous.hash);
	await expect(
		answerReviewItem(
			ctx,
			id,
			{
				action: "google_conflict",
				decision: "keep_google",
				hash: previous.hash,
				etag: previous.etag,
			},
			"owner",
		),
	).rejects.toMatchObject({ code: "conflict" });
	expect(await getReviewRow(ctx.db, id)).toEqual(before);
	expect((await choose(id, "keep_google")).status).toBe(200);
	expect((await getReviewRow(ctx.db, id)).status).toBe("resolved");
});
it("leaves a conflict made obsolete before merge dismissed", async () => {
	const { ctx, source, merge, undo, id } = await conflict();
	const { updated_at } = await ctx.db
		.selectFrom("person")
		.select("updated_at")
		.where("id", "=", source)
		.executeTakeFirstOrThrow();
	await savePerson(
		ctx,
		source,
		{ edit: person({ latin: "Taylor" }, { note: "there" }), baseUpdatedAt: updated_at },
		"owner",
	);
	await merge();
	await undo();
	const state = (await getReviewRow(ctx.db, id)).status;
	const result = await send();
	expect({ state, skipped: result?.skipped }).toEqual({ state: "dismissed", skipped: 0 });
});
it("restores the deferred earlier merge after a send under the outer keeper", async () => {
	const { ctx, row, kept, source, original } = await deletion();
	expect((await choose(row.id, "later")).status).toBe(200);
	expect(reviewPayload(await getReviewRow(ctx.db, row.id), "google_merged").deferred).toBe(true);
	const third = await add("Outer");
	await mergePeople(ctx, third, kept, "owner");
	await send();
	const reused = await getReviewRow(ctx.db, row.id);
	expect(reused.person_id).toBe(third);
	expect(reviewPayload(reused, "google_merged").deferred).toBe(false);
	await undoMergePeople(ctx, kept, "owner");
	expect(await link(source)).toEqual(original);
	const restored = await getReviewRow(ctx.db, row.id);
	await send();
	const next = await getReviewRow(ctx.db, row.id);
	expect(
		[restored, next].map((r) => [
			r.status,
			r.person_id === kept,
			JSON.parse(r.payload_json).deferred,
		]),
	).toEqual([
		["open", true, true],
		["open", true, true],
	]);
});
it("answers a restored extra question on the first attempt with its original keeper's hash", async () => {
	const { ctx, kept, source, row, original, control } = await deletion();
	const initial = reviewPayload(row, "google_merged");
	const outer = await add("Outer");
	await mergePeople(ctx, outer, kept, "owner");
	await send();
	const reused = await getReviewRow(ctx.db, row.id);
	expect(reused.person_id).toBe(outer);
	expect(reviewPayload(reused, "google_merged").hash).not.toBe(initial.hash);
	await undoMergePeople(ctx, kept, "owner");
	const restored = await getReviewRow(ctx.db, row.id);
	expect(restored).toMatchObject({ person_id: kept, status: "open" });
	// A screen that still shows the question under Outer is stale once Alex keeps it again.
	const shownUnderOuter = await fixture().client.request(`/api/review/${row.id}/answer`, {
		method: "POST",
		body: JSON.stringify({
			action: "google_merged",
			decision: "keep",
			hash: reviewPayload(reused, "google_merged").hash,
		}),
	});
	expect(shownUnderOuter.status).toBe(409);
	expect((await choose(row.id, "keep")).status).toBe(200);
	expect(reviewPayload(restored, "google_merged").hash).toBe(initial.hash);
	expect((await getReviewRow(ctx.db, row.id)).status).toBe("resolved");
	expect((await link(source)).keep_after_merge).toBe(1);
	expect(control.google.contacts.has(original.resource_name)).toBe(true);
});

it("restores the active extra question when only its keeper is stopped", async () => {
	const { ctx, control, row, kept } = await deletion();
	control.google.deleteContact((await link(kept)).resource_name);
	await send();
	expect((await choose((await question("google_deleted")).row.id, "stop")).status).toBe(200);
	expect((await choose(row.id, "later")).status).toBe(200);
	const third = await add("Outer");
	await mergePeople(ctx, third, kept, "owner");
	await undoMergePeople(ctx, kept, "owner");
	await send();
	expect((await getReviewRow(ctx.db, row.id)).status).toBe("open");
});
it("retires a pre-upgrade stopped extra question", async () => {
	const { ctx, row, source, original } = await deletion();
	const requests = vi.spyOn(globalThis, "fetch");
	// Same durable state as a send by the previous implementation for a stopped link with a live remote.
	await ctx.db
		.updateTable("google_link")
		.set({ deleted_in_google: 1 })
		.where("person_id", "=", source)
		.execute();
	await send();
	const keep = await choose(row.id, "keep");
	const del = await choose(row.id, "delete");
	await send();
	const reads = requests.mock.calls
		.map(([input]) => new URL(input instanceof Request ? input.url : String(input)))
		.filter((url) => url.pathname.endsWith("people:batchGet"));
	expect(reads).toHaveLength(2);
	for (const url of reads)
		expect(url.searchParams.getAll("resourceNames")).not.toContain(original.resource_name);
	expect((await link(source)).deleted_in_google).toBe(1);
	expect((await getReviewRow(ctx.db, row.id)).resolution_json).toBe(
		JSON.stringify({ reason: "stopped" }),
	);
	expect({
		status: (await getReviewRow(ctx.db, row.id)).status,
		keep: keep.status,
		del: del.status,
	}).toEqual({ status: "dismissed", keep: 409, del: 409 });
});
it("rejects Keep on a second connection while DELETE is still reserved", async () => {
	const { ctx, row, answer, source, control, original } = await deletion();
	const real = globalThis.fetch;
	let checked = false;
	const peer = await openSecondDatabase(fixture().runtime.dataDir);
	try {
		vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
			if (init?.method === "DELETE") {
				fixture().advance(46000);
				await expect(
					undoMergePeople({ ...ctx, db: peer.db }, source, "owner"),
				).rejects.toMatchObject({ details: { reason: "google_delete_in_progress" } });
				const payload = reviewPayload(row, "google_merged");
				await expect(
					answerReviewItem(
						{ ...ctx, db: peer.db },
						row.id,
						{ action: "google_merged", hash: payload.hash, decision: "keep" },
						"owner",
					),
				).rejects.toMatchObject({
					code: "conflict",
					details: { reason: "google_delete_in_progress" },
				});
				checked = true;
			}
			return real(url, init);
		});
		const res = await answer();
		const final = await getReviewRow(ctx.db, row.id);
		expect({
			checked,
			del: res.status,
			decision: JSON.parse(final.resolution_json ?? "{}").decision,
			remote: control.google.contacts.has(original.resource_name),
		}).toEqual({ checked: true, del: 200, decision: "delete", remote: false });
	} finally {
		await peer.close();
	}
});
it("cleans expired reservations when a send discovers the crashed deletion", async () => {
	const { ctx, source, original, control } = await deletion();
	const key = googleDeleteKey(source);
	await ctx.db
		.insertInto("auth_secret")
		.values({ key, value_json: "crashed", updated_at: ctx.now().toISOString() })
		.execute();
	control.google.deleteContact(original.resource_name);
	fixture().advance(70000);
	await send();
	expect(await ctx.db.selectFrom("google_link").selectAll().execute()).toHaveLength(1);
	expect(
		await ctx.db.selectFrom("auth_secret").select("key").where("key", "=", key).execute(),
	).toEqual([]);
});
it("protects undo for 70s on a second handle and blocks restore and start-over", async () => {
	const { ctx, source, answer, undo } = await deletion();
	const real = globalThis.fetch;
	const peer = await openSecondDatabase(fixture().runtime.dataDir);
	try {
		vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
			if (init?.method === "DELETE") {
				await expect(requireEmpty(peer.db)).rejects.toMatchObject({ code: "conflict" });
				const res = await fixture().client.request("/api/google/start-over", {
					method: "POST",
					body: JSON.stringify({
						email: "new@example.com",
						linkEmail: "old@example.com",
						confirmed: true,
					}),
				});
				expect(res.status).toBe(503);
				fixture().advance(69999);
				await expect(
					undoMergePeople({ ...ctx, db: peer.db }, source, "owner"),
				).rejects.toMatchObject({ details: { reason: "google_delete_in_progress" } });
			}
			return real(url, init);
		});
		expect((await answer()).status).toBe(200);
		expect(await undo()).toMatchObject({ googleContactDeleted: true });
	} finally {
		await peer.close();
	}
});
it("allows undo at exactly 70s without a live request", async () => {
	const { ctx, source, undo } = await deletion();
	const key = googleDeleteKey(source);
	await ctx.db
		.insertInto("auth_secret")
		.values({ key, value_json: "crashed", updated_at: ctx.now().toISOString() })
		.execute();
	fixture().advance(70000);
	await undo();
	expect(
		await ctx.db.selectFrom("auth_secret").select("key").where("key", "=", key).execute(),
	).toEqual([]);
});
it("Send again only works after undo of a stopped extra", async () => {
	const { ctx, source, control, merge, undo, original, missing } = await setup();
	await missing("stop");
	await merge();
	const input = { personId: source, resourceName: original.resource_name };
	await expect(sendAgainGoogle(ctx, input)).rejects.toMatchObject({ code: "conflict" });
	control.google.edit(original.resource_name, {});
	await send();
	await undo();
	expect((await link(source)).deleted_in_google).toBe(1);
	expect(await sendAgainGoogle(ctx, input)).toMatchObject({ outcome: "resume" });
	expect((await link(source)).deleted_in_google).toBe(0);
	expect((await send())?.created).toBe(0);
});
async function unconfirmedDeletion() {
	const pair = await deletion();
	const { ctx, row, answer, control, original, undo } = pair;
	const real = globalThis.fetch;
	vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
		if (init?.method === "DELETE") {
			if (control.google.contacts.has(original.resource_name)) {
				const committed = await real(url, init);
				expect(committed.ok).toBe(true);
				throw new TypeError("lost reply");
			}
			const res = await real(url, init);
			expect(res.status).toBe(404);
			control.enqueue({ status: 403 });
			return res;
		}
		return real(url, init);
	});
	const result = await answer();
	expect(control.requests.filter((r) => r.method === "DELETE")).toHaveLength(2);
	expect(control.google.contacts.has(original.resource_name)).toBe(false);
	expect(result.status).toBe(502);
	expect((await getReviewRow(ctx.db, row.id)).status).toBe("open");
	fixture().advance(120_000);
	await expect(undo()).rejects.toMatchObject({ details: { reason: "google_delete_unconfirmed" } });
	return pair;
}

it("allows undo after Start over clears an unconfirmed DELETE", async () => {
	const { ctx, control, undo, kept } = await unconfirmedDeletion();
	const linkEmail = control.google.email;
	const email = "new@example.com";
	await switchTo(email);
	await startOverGoogle(ctx, { email, linkEmail });
	await expect(undo()).resolves.toEqual({ keptId: kept });
	expect(await ctx.db.selectFrom("google_link").selectAll().execute()).toEqual([]);
});

it("records a committed DELETE after a lost reply, NOT_FOUND retry and failed recheck", async () => {
	const { ctx, source, row, undo } = await unconfirmedDeletion();
	await send();
	const state = (await getReviewRow(ctx.db, row.id)).status;
	const count = (
		await ctx.db
			.selectFrom("change_log")
			.select("id")
			.where("action", "=", "google_contact_deleted")
			.where("entity_id", "=", source)
			.execute()
	).length;
	const undone = await undo();
	expect({ state, count, warn: undone.googleContactDeleted }).toEqual({
		state: "resolved",
		count: 1,
		warn: true,
	});
});

it("does not resurrect Google data after permanent erasure during DELETE", async () => {
	const { ctx, source, kept, answer, original, control } = await deletion();
	const real = globalThis.fetch;
	let erased = false;
	vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
		if (init?.method === "DELETE") {
			const blocked = await fixture().client.request(`/api/people/${kept}`, {
				method: "DELETE",
				body: JSON.stringify({ deleteCards: true }),
			});
			expect(blocked.status).toBe(409);
			expect(await blocked.json()).toMatchObject({
				error: { details: { reason: "google_delete_in_progress" } },
			});
			fixture().advance(70_000);
			await deletePerson(ctx, kept, { deleteCards: true }, "owner");
			erased = true;
		}
		return real(url, init);
	});
	const res = await answer();
	expect(erased).toBe(true);
	expect(control.google.contacts.has(original.resource_name)).toBe(false);
	expect(await ctx.db.selectFrom("person").select("id").execute()).toEqual([]);
	const changes = await ctx.db
		.selectFrom("change_log")
		.selectAll()
		.where("entity_id", "=", source)
		.execute();
	expect(res.status).toBe(404);
	expect(changes).toEqual([]);
	expect(JSON.stringify(await ctx.db.selectFrom("change_log").selectAll().execute())).not.toContain(
		original.resource_name,
	);
});
it("preserves the owner of an inherited contact renamed during the merge", async () => {
	const { ctx, source, kept, original, control, merge, undo } = await setup(true);
	await merge();
	const renamed = control.google.rename(original.resource_name);
	await send();
	expect((await link(kept)).resource_name).toBe(renamed);
	await undo();
	const links = await ctx.db
		.selectFrom("google_link")
		.select(["person_id", "resource_name"])
		.execute();
	const next = await send();
	expect({
		owners: links.length,
		canonical: links.some((x) => x.person_id === source && x.resource_name === renamed),
		conflicts: next?.conflicts,
	}).toEqual({ owners: 1, canonical: true, conflicts: 0 });
});
it("allows undo when another person now owns the original resource name", async () => {
	const { ctx, source, kept, original, control, merge, undo, missing } = await setup(true);
	await merge();
	await missing("recreate");
	const peer = await add("Third");
	await send();
	const replacement = await link(kept);
	const other = await link(peer);
	control.google.rename(other.resource_name, original.resource_name);
	await send();
	expect((await link(peer)).resource_name).toEqual(original.resource_name);
	await undo();
	expect(await link(kept)).toEqual(replacement);
	const shared = await question("google_deleted");
	expect(shared.row.person_id).toBe(source);
	expect(shared.payload.mergedWith).toEqual({
		personId: peer,
		resourceName: original.resource_name,
	});
	expect(await send()).toMatchObject({ created: 0, conflicts: 1 });
	expect((await choose(shared.row.id, "stop")).status).toBe(200);
	expect(await send()).toMatchObject({ created: 0, skipped: 1 });
	expect((await link(peer)).resource_name).toEqual(original.resource_name);
	expect(
		(
			await ctx.db
				.selectFrom("person")
				.select("status")
				.where("id", "=", source)
				.executeTakeFirstOrThrow()
		).status,
	).toBe("active");
});
async function switchTo(email: string) {
	const { client, control, connect } = fixture();
	expect((await client.request("/api/google/disconnect", { method: "POST" })).ok).toBe(true);
	control.google.email = email;
	await connect();
}

it("does not restore an inherited link after rebinding accounts without Start over", async () => {
	const { ctx, control, kept, merge, missing, undo } = await setup(true);
	const initial = control.google.email;
	await merge();
	// Create again removes the last link, allowing the next send to bind a different account.
	await missing("recreate");
	await switchTo("new@example.com");
	expect((await send())?.created).toBe(1);
	await missing("recreate", (await link(kept)).resource_name);
	await switchTo(initial);
	expect((await send())?.created).toBe(1);
	const replacement = await link(kept);
	await undo();
	expect(await ctx.db.selectFrom("google_link").selectAll().execute()).toEqual([replacement]);
});

it("does not revive a stopped link after Start over and a later return to the old account", async () => {
	const { ctx, source, control, missing, undo } = await setup();
	await missing("stop");
	const target = await add("Unlinked");
	await mergePeople(ctx, target, source, "owner");
	const initial = control.google.email;
	await switchTo("new@example.com");
	expect(
		(
			await fixture().client.request("/api/google/start-over", {
				method: "POST",
				body: JSON.stringify({ email: control.google.email, linkEmail: initial, confirmed: true }),
			})
		).status,
	).toBe(204);
	await switchTo(initial);
	await send();
	expect(
		await ctx.db
			.selectFrom("google_link")
			.select("person_id")
			.where("person_id", "=", source)
			.execute(),
	).toEqual([]);
	await undo();
	expect(
		await ctx.db
			.selectFrom("google_link")
			.select("deleted_in_google")
			.where("person_id", "=", source)
			.execute(),
	).toEqual([]);
});

it("a restored copy sees no reservation and reconciles a missing contact on send", async () => {
	const { ctx, answer, source, original, control } = await deletion();
	const target = await createTestRuntime(
		{ MYNETWORK_TEST_GOOGLE_ORIGIN: fixture().url },
		{ now: ctx.now },
	);
	try {
		target.ctx.masterKey = ctx.masterKey;
		const path = join(fixture().runtime.dataDir, "inflight.zip");
		const real = globalThis.fetch;
		let restored = false;
		vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
			if (init?.method === "DELETE") {
				const key = googleDeleteKey(source);
				const reservation = await ctx.db
					.selectFrom("auth_secret")
					.select("value_json")
					.where("key", "=", key)
					.executeTakeFirstOrThrow();
				const log = JSON.stringify(await ctx.db.selectFrom("change_log").selectAll().execute());
				expect(JSON.parse(reservation.value_json)).toMatchObject({
					linkEmail: control.google.email,
					generation: 0,
				});
				expect(log).not.toContain(key);
				expect(log).not.toContain(reservation.value_json);
				await writeInstallationBackup(ctx, createWriteStream(path));
				await restoreInstallationBackup(target.ctx, path);
				expect(await readSetting(target.ctx.db, "googleRun")).toEqual(
					await readSetting(ctx.db, "googleRun"),
				);
				expect(
					await target.ctx.db
						.selectFrom("auth_secret")
						.select("key")
						.where("key", "=", key)
						.execute(),
				).toEqual([]);
				await undoMergePeople(target.ctx, source, "owner");
				restored = true;
			}
			return real(url, init);
		});
		expect((await answer()).status).toBe(200);
		expect(restored).toBe(true);
		expect(control.google.contacts.has(original.resource_name)).toBe(false);
		await queueSend(target.ctx);
		await googleWorker(target.ctx).idle();
		expect((await googleStatus(target.ctx)).last).toMatchObject({
			created: 0,
			conflicts: 1,
			failed: 0,
		});
	} finally {
		await target.dispose();
	}
});
it.each([false, true])(
	"a late DELETE from account one cannot unlink a new contact after Start over (return to old account %s)",
	async (reconnect) => {
		const { ctx, answer, kept, original, control, row } = await deletion();
		const real = globalThis.fetch;
		let reset = false;
		vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
			const response = await real(url, init);
			if (init?.method === "DELETE") {
				fixture().advance(46000);
				const linkEmail = control.google.email;
				const email = "new@example.com";
				await switchTo(email);
				const r = await fixture().client.request("/api/google/start-over", {
					method: "POST",
					body: JSON.stringify({ email, linkEmail, confirmed: true }),
				});
				expect(r.status).toBe(204);
				if (reconnect) await switchTo(linkEmail);
				await send();
				// Model a resource name collision between accounts using the emulator.
				control.google.rename((await link(kept)).resource_name, original.resource_name);
				await send();
				expect((await link(kept)).resource_name).toEqual(original.resource_name);
				reset = true;
			}
			return response;
		});
		const res = await answer();
		expect(reset).toBe(true);
		expect(res.status).toBe(200);
		const state = await getReviewRow(ctx.db, row.id);
		const deletionLog = await ctx.db
			.selectFrom("change_log")
			.select("before_json")
			.where("action", "=", "google_contact_deleted")
			.executeTakeFirstOrThrow();
		expect(JSON.parse(deletionLog.before_json ?? "{}")).toMatchObject({
			generation: 0,
			resourceName: original.resource_name,
		});
		const size = control.google.contacts.size;
		const next = await send();
		expect(control.google.contacts.size - size).toBe(next?.created);
		expect({
			resolution: JSON.parse(state.resolution_json ?? "{}").decision,
			created: next?.created,
		}).toEqual({ resolution: "start_over", created: 0 });
	},
);
it("restores a shared question when only the peer's unrelated note changed", async () => {
	const { ctx, source, kept, control, original } = await setup();
	control.google.fold(original.resource_name, (await link(kept)).resource_name);
	await send();
	const { row, payload } = await question("google_deleted");
	expect(payload.mergedWith?.personId).toBe(kept);
	const third = await add("Outer");
	await send();
	await mergePeople(ctx, third, source, "owner");
	await ctx.db.updateTable("person").set({ note: "updated" }).where("id", "=", kept).execute();
	await send();
	await undoMergePeople(ctx, source, "owner");
	const status = (await getReviewRow(ctx.db, row.id)).status;
	await send();
	expect((await question("google_deleted")).payload).toEqual(payload);
	expect(status).toBe("open");
});

it.each(["keep", "later", "delete"] as const)(
	"checks for a new reservation after lookup before accepting %s",
	async (decision) => {
		const { ctx, source, row, control, original } = await deletion();
		const real = globalThis.fetch;
		let injected = false;
		vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
			const response = await real(url, init);
			if (!injected && String(url).includes("people:batchGet")) {
				injected = true;
				await ctx.db
					.insertInto("auth_secret")
					.values({
						key: googleDeleteKey(source),
						value_json: "other",
						updated_at: ctx.now().toISOString(),
					})
					.execute();
			}
			return response;
		});
		const result = await choose(row.id, decision);
		expect(injected).toBe(true);
		expect(result.status).toBe(409);
		expect(await result.json()).toMatchObject({
			error: { details: { reason: "google_delete_in_progress" } },
		});
		expect(await getReviewRow(ctx.db, row.id)).toEqual(row);
		expect(await link(source)).toEqual(original);
		expect(control.requests.some((r) => r.method === "DELETE")).toBe(false);
	},
);

it.each(["keep", "delete"] as const)(
	"keeps an explicit %s answer under the outer keeper through undo",
	async (decision) => {
		const { ctx, kept, row } = await deletion();
		expect((await choose(row.id, "later")).status).toBe(200);
		const third = await add("Outer");
		await mergePeople(ctx, third, kept, "owner");
		await send();
		expect((await choose(row.id, decision)).status).toBe(200);
		const answered = await getReviewRow(ctx.db, row.id);
		await undoMergePeople(ctx, kept, "owner");
		expect(await getReviewRow(ctx.db, row.id)).toEqual(answered);
		expect(answered.status).toBe("resolved");
	},
);

it.each(["gone", "renamed"] as const)(
	"settles an uncertain DELETE on the next answer when the contact is %s",
	async (outcome) => {
		const { ctx, source, original, control, row, answer, undo } = await deletion();
		const real = globalThis.fetch;
		let renamed = "";
		vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
			if (init?.method !== "DELETE") return real(url, init);
			if (outcome === "renamed") renamed = control.google.rename(original.resource_name);
			else control.google.deleteContact(original.resource_name);
			const res = await real(url, init);
			expect(res.status).toBe(404);
			control.enqueue({ status: 403 });
			return res;
		});
		expect((await answer()).status).toBe(502);
		fixture().advance(70_000);
		await expect(undo()).rejects.toMatchObject({
			details: { reason: "google_delete_unconfirmed" },
		});
		const retry = await answer();
		expect(control.requests.filter((r) => r.method === "DELETE")).toHaveLength(1);
		if (outcome === "gone") {
			expect(retry.status).toBe(200);
			expect(await undo()).toMatchObject({ googleContactDeleted: true });
		} else {
			expect(retry.status).toBe(409);
			expect((await link(source)).resource_name).toBe(renamed);
			expect(reviewPayload(await getReviewRow(ctx.db, row.id), "google_merged").resourceName).toBe(
				renamed,
			);
			expect(await undo()).not.toHaveProperty("googleContactDeleted");
			expect((await send())?.created).toBe(0);
		}
	},
);

it("limits expired reservation cleanup and leaves fresh and unrelated keys alone", async () => {
	const { ctx } = await setup();
	const expired = Array.from({ length: 102 }, (_, i) => googleDeleteKey(String(i)));
	const unrelated = "googleXdelete:other";
	const insert = (keys: string[]) =>
		ctx.db
			.insertInto("auth_secret")
			.values(
				keys.map((key) => ({
					key,
					value_json: "interrupted",
					updated_at: ctx.now().toISOString(),
				})),
			)
			.execute();
	await insert([...expired, unrelated]);
	fixture().advance(70_000);
	const fresh = googleDeleteKey("fresh");
	await insert([fresh]);
	await send();
	const remaining = async () =>
		(
			await ctx.db
				.selectFrom("auth_secret")
				.select("key")
				.where("key", "in", [...expired, unrelated, fresh])
				.execute()
		).map((r) => r.key);
	expect(await remaining()).toHaveLength(4);
	await send();
	expect((await remaining()).sort()).toEqual([fresh, unrelated].sort());
});

it("tracks the identity of an inherited link from a pre-upgrade baseline through two renames", async () => {
	const { ctx, source, original, control, merge, undo } = await setup(true);
	const baseline = JSON.parse(original.baseline_json);
	delete baseline.linkId;
	await ctx.db
		.updateTable("google_link")
		.set({ baseline_json: JSON.stringify(baseline) })
		.where("person_id", "=", source)
		.execute();
	await merge();
	const first = control.google.rename(original.resource_name);
	await send();
	const second = control.google.rename(first);
	await send();
	await undo();
	expect((await link(source)).resource_name).toBe(second);
});

it("returns a kept extra link without a deletion warning", async () => {
	const { source, original, row, undo } = await deletion();
	expect((await choose(row.id, "keep")).status).toBe(200);
	expect(await undo()).not.toHaveProperty("googleContactDeleted");
	expect(await link(source)).toEqual(original);
});

it("retains the extra deletion warning after another contributor and the answer are erased", async () => {
	const { ctx, kept, merge, undo } = await setup();
	const other = await add("Morgan");
	await mergePeople(ctx, kept, other, "owner");
	await merge();
	await send();
	const { row } = await question("google_merged");
	expect((await choose(row.id, "delete")).status).toBe(200);
	expect(await undoMergePeople(ctx, other, "owner")).not.toHaveProperty("googleContactDeleted");
	await deletePerson(ctx, other, { deleteCards: true }, "owner");
	await expect(getReviewRow(ctx.db, row.id)).rejects.toMatchObject({ code: "not_found" });
	expect(await undo()).toMatchObject({ googleContactDeleted: true });
});

it("ignores a deletion from an earlier generation after Start over and a return to the same account", async () => {
	const { ctx, source, control, answer, merge, undo } = await deletion();
	const linkEmail = control.google.email;
	expect((await answer()).status).toBe(200);
	expect(await undo()).toMatchObject({ googleContactDeleted: true });
	await switchTo("next@example.com");
	await startOverGoogle(ctx, { email: control.google.email, linkEmail });
	await switchTo(linkEmail);
	await send();
	await merge();
	// This time Google lost the extra independently. No link returns to mask an old event.
	control.google.deleteContact((await link(source)).resource_name);
	await send();
	expect(await undo()).not.toHaveProperty("googleContactDeleted");
	expect(
		await ctx.db
			.selectFrom("google_link")
			.select("person_id")
			.where("person_id", "=", source)
			.execute(),
	).toEqual([]);
	const events = await ctx.db
		.selectFrom("change_log")
		.select("before_json")
		.where("entity_id", "=", source)
		.where("action", "=", "google_contact_deleted")
		.execute();
	expect(events).toHaveLength(1);
	const run = await readSetting(ctx.db, "googleRun");
	expect(JSON.parse(events[0]?.before_json ?? "null")).toMatchObject({
		linkEmail: run.linkEmail,
		generation: run.generation - 1,
	});
});
