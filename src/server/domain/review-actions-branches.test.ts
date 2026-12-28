import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { googleLeaseFixture } from "../../../test/helpers/google-lease.ts";
import { legacyPersonUndo } from "../../../test/helpers/legacy-merge.ts";
import { identity, person } from "../../../test/helpers/people.ts";
import { createTestRuntime, type TestRuntime } from "../../../test/helpers/runtime.ts";
import { Hold, readsTable } from "../../../test/helpers/staging.ts";
import { reviewSubject } from "../../shared/review.ts";
import type { AppContext } from "../context.ts";
import { currentMerge } from "./changelog.ts";
import { mergePeople, undoMergePeople } from "./merge.ts";
import { getPerson, savePerson } from "./people.ts";
import { getReviewRow, openReviewItem } from "./review.ts";
import { answerReviewItem, listReviewWithContext } from "./review-actions.ts";

describe("Review and merge history", () => {
	let runtime: TestRuntime;
	let ctx: AppContext;
	beforeEach(async () => {
		runtime = await createTestRuntime();
		ctx = runtime.ctx;
	});
	afterEach(async () => runtime.dispose());

	const add = (latin: string) =>
		savePerson(ctx, null, { edit: person({ latin }), baseUpdatedAt: null }, "owner");

	it("directs a duplicate role answer to the preview and leaves both roles and the question untouched", async () => {
		const role = (latin: string) => identity({ local: "範例科技" }, [{ latin }]);
		const edit = person({ local: "王大明" }, { identities: [role("Director"), role("Chair")] });
		const saved = await savePerson(ctx, null, { edit, baseUpdatedAt: null }, "owner");
		const [a, b] = saved.identities.map((role) => role.id);
		expect.assert(a && b);
		const id = await openReviewItem(ctx.db, ctx.now().toISOString(), {
			kind: "duplicate_role",
			subjectKey: reviewSubject.duplicateRole(a, b),
			personId: saved.id,
			payload: { identityIds: [a, b] },
		});
		expect.assert(id);
		const question = await getReviewRow(ctx.db, id);
		await expect(
			answerReviewItem(ctx, id, { action: "merge", keepPersonId: saved.id }, "owner"),
		).rejects.toMatchObject({
			code: "bad_request",
			message: "Use the role merge preview to combine these roles, or dismiss to keep both.",
		});
		expect(await getReviewRow(ctx.db, id)).toEqual(question);
		expect(await getPerson(ctx.db, saved.id)).toEqual(saved);
	});

	it("returns the winning contact without a second merge when another window merges the pair during an answer", async () => {
		const kept = await add("David Wang");
		const other = await add("D. Wang");
		const id = await openReviewItem(ctx.db, ctx.now().toISOString(), {
			kind: "duplicate_person",
			subjectKey: reviewSubject.duplicatePair(kept.id, other.id),
			personId: kept.id,
			payload: {
				scope: "pair",
				personIds: [kept.id, other.id],
				reasons: ["email"],
				faceSimilarity: null,
			},
		});
		expect.assert(id);
		const hold = new Hold(readsTable("review_item"));
		const answering = answerReviewItem(
			{ ...ctx, db: ctx.db.withPlugin(hold) },
			id,
			{ action: "merge", keepPersonId: other.id },
			"owner",
		);
		try {
			await hold.reached;
			await mergePeople(ctx, kept.id, other.id, "owner");
			const winner = await getReviewRow(ctx.db, id);
			hold.release();
			const result = await answering;
			expect(result).toMatchObject({ personId: kept.id, item: { id, status: "resolved" } });
			expect(result).not.toHaveProperty("mergedId");
			expect(await getReviewRow(ctx.db, id)).toEqual(winner);
			expect(
				await ctx.db
					.selectFrom("change_log")
					.select("entity_id")
					.where("entity_type", "=", "merge")
					.execute(),
			).toEqual([{ entity_id: other.id }]);
		} finally {
			hold.release();
		}
	});

	it("omits the undo id when a redirect is undone while loading the keeper", async () => {
		const keeper = await add("David Wang");
		const source = await add("D. Wang");
		const { mergeId } = await mergePeople(ctx, keeper.id, source.id, "owner");
		expect((await getPerson(ctx.db, source.id)).mergeId).toBe(mergeId);
		const hold = new Hold(readsTable("identity"));
		const detail = getPerson(ctx.db.withPlugin(hold), source.id);
		try {
			await hold.reached;
			await undoMergePeople(ctx, source.id, "owner", mergeId);
			hold.release();
			const redirected = await detail;
			expect(redirected.id).toBe(keeper.id);
			expect(redirected).not.toHaveProperty("mergeId");
			expect((await getPerson(ctx.db, source.id)).id).toBe(source.id);
		} finally {
			hold.release();
		}
	});

	it("does not apply a legacy undo with missing history to a later merge of the same contact", async () => {
		const keeper = await add("David Wang");
		const source = await add("D. Wang");
		const first = await mergePeople(ctx, keeper.id, source.id, "owner");
		await undoMergePeople(ctx, source.id, "owner", first.mergeId);
		await legacyPersonUndo(ctx.db, source.id);
		await ctx.db.deleteFrom("change_log").where("group_id", "=", first.mergeId).execute();
		expect(await currentMerge(ctx.db, source.id, "merge")).toBeUndefined();
		const second = await mergePeople(ctx, keeper.id, source.id, "owner");
		expect((await getPerson(ctx.db, source.id)).mergeId).toBe(second.mergeId);
	});
});

describe("Google Review context", () => {
	const { fixture, add, send, link } = googleLeaseFixture();
	it("includes the other local owner of a folded Google contact on a one-question page", async () => {
		const { ctx, control } = fixture();
		const id = await add();
		const keeper = await add(person({ local: "林美晴" }));
		expect(await send()).toMatchObject({ created: 2 });
		const resourceName = (await link(id)).resource_name;
		const target = (await link(keeper)).resource_name;
		control.google.fold(resourceName, target);
		expect(await send()).toMatchObject({ conflicts: 1 });
		const page = await listReviewWithContext(ctx.db, {
			status: "open",
			kind: "google_deleted",
			limit: 1,
		});
		expect(page.items).toMatchObject([
			{
				personId: id,
				kind: "google_deleted",
				payload: { resourceName, mergedWith: { personId: keeper, resourceName: target } },
			},
		]);
		expect(page.people[id]?.name.latin).toBe("David Wang");
		expect(page.people[keeper]?.name.local).toBe("林美晴");
	});
});
