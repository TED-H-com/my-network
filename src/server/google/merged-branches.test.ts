import { expect, it } from "vitest";
import { googleLeaseFixture } from "../../../test/helpers/google-lease.ts";
import { person } from "../../../test/helpers/people.ts";
import { Hold, readsTable } from "../../../test/helpers/staging.ts";
import { archivePerson } from "../domain/lifecycle.ts";
import { googleDeleteKey, mergePeople, pendingDeleteKey } from "../domain/merge.ts";
import { getReviewRow, reviewPayload } from "../domain/review.ts";
import { answerReviewItem } from "../domain/review-actions.ts";
import { moveGoogleLink } from "./links.ts";
import { answerMerged, mergedLinks, readMergedState } from "./merged.ts";

const { fixture, add, send, link, duringHold } = googleLeaseFixture();
const stale = { code: "conflict", message: "The Google contact changed. Review it again." };
const batchGet = "/v1/people:batchGet";
const deletes = () => fixture().control.requests.filter((r) => r.method === "DELETE");
const log = () =>
	fixture()
		.ctx.db.selectFrom("change_log")
		.selectAll()
		.where("action", "=", "google_contact_deleted")
		.execute();

async function setup() {
	const { ctx } = fixture();
	const kept = await add();
	const extra = await add(person({}, { nickname: "小明" }));
	expect(await send()).toMatchObject({ created: 2 });
	await mergePeople(ctx, kept, extra, "owner");
	expect(await send()).toMatchObject({ failed: 0, error: null });
	const row = await ctx.db
		.selectFrom("review_item")
		.selectAll()
		.where("kind", "=", "google_merged")
		.where("status", "=", "open")
		.executeTakeFirstOrThrow();
	const payload = reviewPayload(row, "google_merged");
	const answer = (decision: "keep" | "delete" | "later") =>
		({ action: "google_merged", decision, hash: payload.hash }) as const;
	const choose = (decision: "keep" | "delete" | "later") =>
		answerReviewItem(ctx, row.id, answer(decision), "owner");
	const reservations = () =>
		ctx.db
			.selectFrom("auth_secret")
			.select("key")
			.where("key", "in", [googleDeleteKey(extra), pendingDeleteKey(extra)])
			.execute();
	return {
		kept,
		extra,
		row,
		payload,
		answer,
		choose,
		reservations,
		question: () => getReviewRow(ctx.db, row.id),
		name: payload.linkedResourceName,
	};
}

it("uses the nickname for an unnamed extra and drops it from a saved send batch after Keep", async () => {
	const { ctx, control } = fixture();
	const { kept, extra, row, payload, name, answer, choose, question } = await setup();
	const links = (await mergedLinks(ctx.db)).get(kept);
	expect.assert(links);
	expect(links).toEqual([
		{ keptId: kept, mergedId: extra, mergedName: "小明", linkedResourceName: name },
	]);
	expect(payload.mergedName).toBe("小明");
	const before = await link(extra);
	await choose("keep");
	expect(await readMergedState(ctx.db, links)).toEqual(new Map());
	const start = control.requests.length;
	await expect(answerMerged(ctx, row, kept, answer("delete"))).rejects.toMatchObject(stale);
	expect(control.requests).toHaveLength(start);
	expect(await question()).toMatchObject({
		status: "resolved",
		resolution_json: JSON.stringify({ decision: "keep" }),
	});
	expect(await link(extra)).toEqual({ ...before, keep_after_merge: 1 });
	expect(control.google.contacts.has(name)).toBe(true);
});

it("skips an incomplete restored merge chain instead of assigning its extra to a guessed keeper", async () => {
	const { ctx } = fixture();
	const { extra, kept, row } = await setup();
	const links = (await mergedLinks(ctx.db)).get(kept);
	expect.assert(links);
	// Merges always record the keeper, but merged_into is nullable.
	await ctx.db.updateTable("person").set({ merged_into: null }).where("id", "=", extra).execute();
	expect(await readMergedState(ctx.db, links)).toEqual(new Map());
	expect(await getReviewRow(ctx.db, row.id)).toEqual(row);
});

it.each(["delete", "keep"] as const)(
	"rejects %s if the keeper's resource name changes during lookup",
	async (decision) => {
		const { ctx, control } = fixture();
		const { kept, extra, row, choose, question, name, reservations } = await setup();
		const before = await link(extra);
		const keeper = await link(kept);
		control.enqueue({}, { hold: "request" });
		const answering = expect(choose(decision)).rejects.toMatchObject(stale);
		const renamed = await duringHold(batchGet, async () => {
			const next = control.google.rename(keeper.resource_name);
			expect(
				await moveGoogleLink(ctx.db, ctx.now().toISOString(), keeper.resource_name, next),
			).toBe(kept);
			return next;
		});
		await answering;
		expect(deletes()).toEqual([]);
		expect(await reservations()).toEqual([]);
		expect(await link(kept)).toEqual({ ...keeper, resource_name: renamed });
		expect(await link(extra)).toEqual(before);
		expect(await question()).toEqual(row);
		expect(control.google.contacts.has(name)).toBe(true);
	},
);

it("keeps a formerly protected extra open if the sharing contact is archived between ownership checks", async () => {
	const { ctx, control } = fixture();
	const { kept, extra, row, name, answer, question } = await setup();
	const other = await add(person({ latin: "Mei Lin" }));
	await send();
	const before = await link(extra);
	control.google.fold((await link(other)).resource_name, name);
	// The first question read checks the target. The second checks for competing shared links.
	let reads = 0;
	const hold = new Hold((node) => readsTable("review_item")(node) && ++reads === 2);
	const answering = expect(
		answerMerged({ ...ctx, db: ctx.db.withPlugin(hold) }, row, kept, answer("keep")),
	).rejects.toMatchObject(stale);
	try {
		await hold.reached;
		await archivePerson(ctx, other, "owner");
	} finally {
		hold.release();
	}
	await answering;
	expect(await question()).toEqual(row);
	expect(await link(extra)).toEqual(before);
	expect(control.google.contacts.has(name)).toBe(true);
});

it.each(["gone", "renamed"])(
	"rechecks the canonical name after DELETE misses a renamed extra that is %s again",
	async (state) => {
		const { control } = fixture();
		const { choose, question, kept, extra, name, reservations } = await setup();
		const keeper = await link(kept);
		const canonical = control.google.rename(name);
		control.enqueue({}, {}, { hold: "request" });
		const deleting = choose("delete");
		const latest = await duringHold(`/v1/${canonical}:deleteContact`, async () => {
			if (state === "renamed") return control.google.rename(canonical);
			control.google.deleteContact(canonical);
			return null;
		});
		if (latest) {
			await expect(deleting).rejects.toMatchObject(stale);
			expect(await link(extra)).toMatchObject({ resource_name: latest, keep_after_merge: 0 });
			expect(reviewPayload(await question(), "google_merged")).toMatchObject({
				resourceName: latest,
				linkedResourceName: latest,
				deferred: false,
			});
			expect((await question()).status).toBe("open");
			expect(await log()).toEqual([]);
		} else {
			expect((await deleting).item.status).toBe("resolved");
			expect(await log()).toMatchObject([{ entity_id: extra }]);
			expect(await fixture().ctx.db.selectFrom("google_link").selectAll().execute()).toEqual([
				keeper,
			]);
		}
		expect(await reservations()).toEqual([]);
		expect(deletes()).toMatchObject([
			{ path: `/v1/${canonical}:deleteContact`, responseStatus: 404 },
		]);
		expect(await link(kept)).toEqual(keeper);
	},
);

async function pending() {
	const { control } = fixture();
	const review = await setup();
	control.enqueue({}, {}, { hold: "request" }, { status: 403 });
	const deleting = expect(review.choose("delete")).rejects.toMatchObject({
		details: { status: 403 },
	});
	await duringHold(`/v1/${review.name}:deleteContact`, async () => {
		control.google.deleteContact(review.name);
	});
	await deleting;
	expect(await review.reservations()).toEqual([{ key: pendingDeleteKey(review.extra) }]);
	return review;
}

it("reports Keep as stale when verification confirms the earlier Delete", async () => {
	const { extra, kept, choose, question, reservations } = await pending();
	const keeper = await link(kept);
	await expect(choose("keep")).rejects.toMatchObject(stale);
	expect(await question()).toMatchObject({
		status: "resolved",
		resolution_json: JSON.stringify({ decision: "delete" }),
	});
	expect(await reservations()).toEqual([]);
	expect(await log()).toMatchObject([{ entity_id: extra }]);
	expect(await fixture().ctx.db.selectFrom("google_link").selectAll().execute()).toEqual([keeper]);
	expect(deletes()).toHaveLength(1);
});

it("only the answer that consumes the pending operation settles and logs the deletion", async () => {
	const { ctx, control } = fixture();
	const { row, kept, extra, answer, choose, reservations } = await pending();
	control.enqueue({}, { hold: "request" });
	const checking = expect(answerMerged(ctx, row, kept, answer("delete"))).rejects.toMatchObject(
		stale,
	);
	const winner = await duringHold(batchGet, () => choose("delete"));
	expect(winner.item.status).toBe("resolved");
	await checking;
	expect(await log()).toMatchObject([{ entity_id: extra }]);
	expect(await reservations()).toEqual([]);
	expect(deletes()).toHaveLength(1);
});

async function switchAccount() {
	const { client, connect, control } = fixture();
	const linkEmail = control.google.email;
	expect((await client.request("/api/google/disconnect", { method: "POST" })).ok).toBe(true);
	const email = "second@example.org";
	control.google.email = email;
	await connect();
	expect(
		(
			await client.request("/api/google/start-over", {
				method: "POST",
				body: JSON.stringify({ email, linkEmail, confirmed: true }),
			})
		).status,
	).toBe(204);
}

it("skips verification on the new account when Start over follows the pending read", async () => {
	const { ctx, control } = fixture();
	const { row, kept, answer, reservations, question } = await pending();
	const hold = new Hold(readsTable("auth_secret"));
	const checking = expect(
		answerMerged({ ...ctx, db: ctx.db.withPlugin(hold) }, row, kept, answer("delete")),
	).rejects.toMatchObject(stale);
	try {
		await hold.reached;
		await switchAccount();
	} finally {
		hold.release();
	}
	const start = control.requests.length;
	await checking;
	expect(control.requests.slice(start)).toEqual([]);
	expect(await reservations()).toEqual([]);
	expect(await question()).toMatchObject({
		status: "dismissed",
		resolution_json: JSON.stringify({ decision: "start_over" }),
	});
	expect(await log()).toEqual([]);
});

it("never carries an uncertain DELETE into the replacement account after Start over", async () => {
	const { ctx, control } = fixture();
	const { row, kept, name, answer, reservations, question } = await setup();
	control.enqueue(
		{},
		{},
		{ hold: "request", status: 404, value: { error: { code: 404, status: "NOT_FOUND" } } },
	);
	const deleting = expect(answerMerged(ctx, row, kept, answer("delete"))).rejects.toMatchObject({
		details: { status: 403 },
	});
	await duringHold(`/v1/${name}:deleteContact`, async () => {
		control.google.deleteContact(name);
		await switchAccount();
		control.enqueue({ status: 403 });
	});
	await deleting;
	expect(deletes()).toMatchObject([{ responseStatus: 404 }]);
	expect(control.requests.at(-1)).toMatchObject({ path: batchGet, responseStatus: 403 });
	expect(await reservations()).toEqual([]);
	expect(await question()).toMatchObject({
		status: "dismissed",
		resolution_json: JSON.stringify({ decision: "start_over" }),
	});
	expect(await log()).toEqual([]);
});

it("rejects a stale extra link before querying Google even when the question is still open", async () => {
	const { ctx, control } = fixture();
	const { extra, name, choose, question, row } = await setup();
	const renamed = control.google.rename(name);
	await moveGoogleLink(ctx.db, ctx.now().toISOString(), name, renamed);
	const start = control.requests.length;
	await expect(choose("keep")).rejects.toMatchObject(stale);
	expect(control.requests.slice(start)).toEqual([]);
	expect(await question()).toEqual(row);
	expect(await link(extra)).toMatchObject({ resource_name: renamed, keep_after_merge: 0 });
});

it("refuses the old Delete after Decide later changes only the open question", async () => {
	const { ctx, control } = fixture();
	const { row, kept, extra, answer, choose, question, payload } = await setup();
	const before = await link(extra);
	await choose("later");
	const deferred = await question();
	expect(deferred.status).toBe("open");
	expect(reviewPayload(deferred, "google_merged")).toEqual({ ...payload, deferred: true });
	const start = control.requests.length;
	await expect(answerMerged(ctx, row, kept, answer("delete"))).rejects.toMatchObject(stale);
	expect(control.requests.slice(start)).toEqual([]);
	expect(await question()).toEqual(deferred);
	expect(await link(extra)).toEqual(before);
});
