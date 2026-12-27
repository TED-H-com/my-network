import { expect, it } from "vitest";
import { googleLeaseFixture } from "../../../test/helpers/google-lease.ts";
import { person } from "../../../test/helpers/people.ts";
import { deletePerson } from "../domain/lifecycle.ts";
import { mergePeople, undoMergePeople } from "../domain/merge.ts";
import { getPerson } from "../domain/people.ts";
import { reviewPayload } from "../domain/review.ts";
import { readSetting, writeSetting } from "../domain/settings.ts";
import { bulkTag } from "../domain/tags.ts";
import {
	askGoogle,
	detachSharedLink,
	moveGoogleLink,
	moveReservations,
	reconcileGoogleLinks,
	sharedReservations,
} from "./links.ts";
import { peopleApi } from "./people.ts";
import { answerGoogle, sendAgainGoogle } from "./sync.ts";

const { fixture, add, send, receive, link, questions, duringHold } = googleLeaseFixture();
const ching = { local: "林美晴", latin: "Meiching Lin" };
const at = () => fixture().ctx.now().toISOString();

async function deletion(id: string) {
	const row = await fixture()
		.ctx.db.selectFrom("review_item")
		.selectAll()
		.where("kind", "=", "google_deleted")
		.where("status", "=", "open")
		.where("person_id", "=", id)
		.executeTakeFirstOrThrow();
	const payload = reviewPayload(row, "google_deleted");
	return {
		row,
		payload,
		answer: (decision: "stop" | "recreate") =>
			answerGoogle(fixture().ctx, row, { action: "google_deleted", decision, ...payload }),
	};
}

// A replacement link belongs to the keeper even if Google reuses the inherited name.
async function undoWithReplacement(stopped: boolean, previous?: string) {
	const { ctx, control } = fixture();
	const id = previous ?? (await add());
	if (!previous) await send();
	const name = (await link(id)).resource_name;
	control.google.deleteContact(name);
	if (stopped) {
		await (await sendMissing(id)).answer("stop");
	}
	const keeper = await add(person(previous ? { latin: "Alex Chen" } : ching));
	await mergePeople(ctx, keeper, id, "owner");
	if (stopped) {
		expect(await sendAgainGoogle(ctx, { personId: keeper })).toMatchObject({ outcome: "create" });
	} else {
		await (await sendMissing(keeper)).answer("recreate");
	}
	expect(await send()).toMatchObject({ created: 1 });
	control.google.rename((await link(keeper)).resource_name, name);
	await send();
	const replacement = await link(keeper);
	await undoMergePeople(ctx, id, "owner");
	expect(await link(keeper)).toEqual(replacement);
	return { ...fixture(), id, keeper, name, alias: await link(id) };
}

async function sendMissing(id: string) {
	expect(await send()).toMatchObject({ conflicts: 1 });
	const question = await deletion(id);
	expect(question.payload).toEqual({ resourceName: (await link(id)).resource_name });
	return question;
}

it("restores a stopped link as a reservation without reopening Stop when undo finds the name occupied", async () => {
	const { ctx, id, name, alias } = await undoWithReplacement(true);
	expect(alias.deleted_in_google).toBe(1);
	expect(await sharedReservations(ctx.db)).toEqual(
		new Map([[name, [{ name, alias: alias.resource_name, target: name }]]]),
	);
	expect((await questions()).filter((q) => q.kind === "google_deleted")).toMatchObject([
		{ person_id: id, status: "resolved", resolution_json: JSON.stringify({ decision: "stop" }) },
	]);
	expect(await send()).toMatchObject({ skipped: 1, created: 0, conflicts: 0 });
	expect(await link(id)).toEqual(alias);
});

it("skips a shared alias when its exact owner moves during the send lookup", async () => {
	const { ctx, control, id, name, alias, keeper } = await undoWithReplacement(false);
	const pending = await deletion(id);
	expect(pending.payload.mergedWith).toEqual({ personId: keeper, resourceName: name });
	// Send only the alias so a second lookup checks the owner outside the batch.
	await bulkTag(ctx, [id], { category: "region", name: "East" }, "add", "owner");
	const [tag] = (await getPerson(ctx.db, id)).tags;
	expect.assert(tag);
	await writeSetting(ctx.db, at(), "googleOptions", { daily: false, tagIds: [tag.id] });
	const start = control.requests.length;
	control.enqueue({}, {}, {}, {}, { hold: "request" });
	const sending = send();
	// The owner itself is folded away. The first lookup already resolved
	// the alias, but no one now owns the exact resource it returned.
	const target = "people/chen";
	control.google.edit(target, { names: [{ givenName: "Alex", familyName: "Chen" }] });
	const detached = await duringHold("/v1/people:batchGet", async () => {
		control.google.fold(name, target);
		return detachSharedLink(ctx.db, keeper, name, target, false);
	});
	expect(await sending).toMatchObject({ skipped: 1, updated: 0, conflicts: 0, failed: 0 });
	expect(
		control.requests.slice(start).filter((r) => r.path.endsWith("batchUpdateContacts")),
	).toEqual([]);
	expect((await link(keeper)).resource_name).toBe(detached);
	expect(await link(id)).toEqual(alias);
	expect((await deletion(id)).row).toEqual(pending.row);
});

it("ignores non-alias rows in the reservation index even when their names sort after shared links", async () => {
	const { ctx } = fixture();
	const id = await add();
	await send();
	// Google names every contact people/..., but the column takes any text, so the range scan
	// can include a row outside that namespace.
	const name = "users/wang";
	await ctx.db
		.updateTable("google_link")
		.set({ resource_name: name })
		.where("person_id", "=", id)
		.execute();
	const before = await link(id);
	expect(await sharedReservations(ctx.db)).toEqual(new Map());
	await moveReservations(ctx.db, new Map([[name, "people/renamed"]]));
	expect(await link(id)).toEqual(before);
});

it("drops a stale rename from the active plan when another reconciliation moved the link first", async () => {
	const { ctx, control } = fixture();
	const id = await add();
	await send();
	const before = await link(id);
	const old = before.resource_name;
	const intermediate = control.google.rename(old);
	const api = peopleApi(ctx);
	const copies = await api.get([old]);
	const latest = control.google.rename(intermediate);
	const current = await api.get([old]);
	// Interleave two real domain calls after the standalone ownership read.
	// Both callers saw the same old link, but only the first update can move it.
	let moved = false;
	const db = ctx.db.withPlugin({
		transformQuery: ({ node }) => node,
		async transformResult({ result }) {
			if (!moved && result.rows[0]?.resource_name === old) {
				moved = true;
				await reconcileGoogleLinks(ctx.db, at(), current);
			}
			return result;
		},
	});
	const plan = await reconcileGoogleLinks(db, at(), copies);
	expect(plan.active.size).toBe(0);
	expect(await link(id)).toEqual({ ...before, resource_name: latest });
	expect(await questions()).toEqual([]);
});

it.each(["stop", "recreate"] as const)(
	"rolls back a stale %s when the same deletion question now covers a replacement",
	async (decision) => {
		const { ctx, control } = fixture();
		const id = await add();
		await send();
		const original = await link(id);
		control.google.deleteContact(original.resource_name);
		const old = await sendMissing(id);
		control.enqueue({}, { hold: "request" });
		const answering = expect(old.answer(decision)).rejects.toMatchObject({ code: "conflict" });
		const replacement = await duringHold("/v1/people:batchGet", async () => {
			const next = "people/replacement";
			await moveGoogleLink(ctx.db, at(), original.resource_name, next);
			await askGoogle(ctx.db, at(), await link(id));
			const fresh = await deletion(id);
			expect(fresh.row.id).toBe(old.row.id);
			expect(fresh.payload).toEqual({ resourceName: next });
			return fresh.row;
		});
		await answering;
		expect((await deletion(id)).row).toEqual(replacement);
		expect(await link(id)).toEqual({ ...original, resource_name: "people/replacement" });
	},
);

it("does not supersede a current Review update with a deletion for a former name", async () => {
	const { ctx, control } = fixture();
	const id = await add();
	await send();
	const original = await link(id);
	const name = control.google.rename(original.resource_name);
	control.google.edit(name, { nicknames: [{ value: "Dave" }] });
	await receive();
	const pending = await questions();
	expect(pending).toMatchObject([{ kind: "google_update", status: "open" }]);
	const current = await link(id);
	expect(current.resource_name).toBe(name);
	await askGoogle(ctx.db, at(), original);
	expect(await link(id)).toEqual(current);
	expect(await questions()).toEqual(pending);
});

it("recovers both stopped aliases from one folded name when their newer reservation expires", async () => {
	const first = await undoWithReplacement(true);
	const { ctx, control, name, keeper, alias } = await undoWithReplacement(true, first.keeper);
	await deletePerson(ctx, keeper, { deleteCards: false }, "owner");
	const pending = await questions();
	const middle = control.google.rename(name);
	expect(await receive()).toMatchObject({ unlinked: 0 });
	expect((await sharedReservations(ctx.db)).get(middle)).toHaveLength(2);
	const latest = control.google.rename(middle);
	control.google.edit(middle, {});
	control.google.deleteContact(middle);
	// Force a new full read. Only the original name still redirects.
	const { syncToken } = await readSetting(ctx.db, "googleRun");
	expect.assert(syncToken);
	control.google.ageToken(syncToken);
	expect(await receive()).toMatchObject({ unlinked: 0, deleted: 0, changed: 0 });
	const reservations = await sharedReservations(ctx.db);
	expect([...reservations.keys()]).toEqual([latest]);
	expect(
		reservations
			.get(latest)
			?.map((r) => r.alias)
			.sort(),
	).toEqual([alias.resource_name, first.alias.resource_name].sort());
	expect(await questions()).toEqual(pending);
});
