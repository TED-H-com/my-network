import { afterEach, beforeEach, expect, it } from "vitest";
import { identity, person } from "../../../test/helpers/people.ts";
import { createTestRuntime, type TestRuntime } from "../../../test/helpers/runtime.ts";
import { reviewSubject as key } from "../../shared/review.ts";
import type { AppContext } from "../context.ts";
import { mergeIdentities, mergePeople, undoMergeIdentities, undoMergePeople } from "./merge.ts";
import { savePerson } from "./people.ts";
import { getReviewRow, openReviewItem } from "./review.ts";
import { answerReviewItem } from "./review-actions.ts";

const at = "2026-05-01T12:00:00.000Z";
const later = "2026-05-02T12:00:00.000Z";
let runtime: TestRuntime;
let ctx: AppContext;
beforeEach(async () => {
	runtime = await createTestRuntime({}, { now: () => new Date(at) });
	ctx = runtime.ctx;
});
afterEach(async () => runtime.dispose());

const reviews = () => ctx.db.selectFrom("review_item").selectAll().orderBy("id").execute();
const history = () => ctx.db.selectFrom("change_log").selectAll().orderBy("id").execute();

async function suggest(personId: string, name: string) {
	const id = await openReviewItem(ctx.db, at, {
		kind: "tag_suggestion",
		subjectKey: key.tagSuggestion(personId),
		personId,
		payload: { tags: [{ name, category: "custom" }] },
	});
	expect.assert(id);
	return getReviewRow(ctx.db, id);
}

it("undo restores a displaced tag suggestion to its source without replacing a newer answer", async () => {
	const add = (latin: string) =>
		savePerson(ctx, null, { edit: person({ latin }), baseUpdatedAt: null }, "owner");
	const { id: source } = await add("David Wang");
	const { id: keeper } = await add("Dave Wang");
	const original = await suggest(source, "Conference");
	const before = await history();
	const { mergeId, ...record } = await mergePeople(ctx, keeper, source, "owner");
	const after = {
		person_id: keeper,
		subject_key: `${key.tagSuggestion(keeper)}:${original.id}`,
		payload_json: original.payload_json,
	};
	expect(record.reviewChanges).toEqual([{ before: original, after }]);
	expect(record.reviewItemIds).toEqual([original.id]);
	expect(await reviews()).toEqual([{ ...original, ...after }]);

	// A restored database can already have an answer under the old subject.
	const newer = await suggest(source, "Exhibitor");
	await answerReviewItem(ctx, newer.id, { action: "dismiss" }, "owner");
	const answered = {
		...newer,
		status: "dismissed",
		resolved_at: at,
		resolution_json: '{"by":"owner"}',
	};
	expect(await reviews()).toEqual([{ ...original, ...after }, answered]);
	const merged = await history();
	expect(merged).toEqual([
		...before,
		expect.objectContaining({
			entity_type: "merge",
			entity_id: source,
			group_id: mergeId,
			action: "merge",
			after_json: JSON.stringify(record),
		}),
		expect.objectContaining({
			entity_type: "person",
			entity_id: keeper,
			group_id: mergeId,
			action: "merge",
		}),
	]);
	await undoMergePeople({ ...ctx, now: () => new Date(later) }, source, "owner", mergeId);
	expect(await reviews()).toEqual([
		{
			...original,
			subject_key: `replaced:${original.id}`,
			status: "dismissed",
			resolved_at: later,
			resolution_json: JSON.stringify({ replacementId: newer.id, mergeId }),
		},
		answered,
	]);
	const log = await history();
	const undo = log.at(-2);
	expect.assert(undo?.after_json);
	expect(JSON.parse(undo.after_json).mergeId).toBe(mergeId);
	expect(log).toEqual([
		...merged,
		expect.objectContaining({
			entity_type: "merge",
			entity_id: source,
			action: "unmerge",
			before_json: JSON.stringify({ keptId: keeper }),
		}),
		expect.objectContaining({
			entity_type: "person",
			entity_id: keeper,
			action: "unmerge",
			group_id: undo.group_id,
			after_json: JSON.stringify({ mergedId: source, ...JSON.parse(undo.after_json) }),
		}),
	]);
});

it.each(["missing resolution", "different answer", "later dismissal"])(
	"role undo preserves a closed comparison with a %s",
	async (reason) => {
		const roles = ["Chair", "Director"].map((latin) =>
			identity({ local: "範例科技" }, [{ latin }]),
		);
		const edit = person({ local: "王大明" }, { identities: roles });
		const saved = await savePerson(ctx, null, { edit, baseUpdatedAt: null }, "owner");
		const [keptId, mergedId] = saved.identities.map((role) => role.id);
		expect.assert(keptId && mergedId);
		const question = {
			kind: "duplicate_role" as const,
			personId: saved.id,
			subjectKey: key.duplicateRole(keptId, mergedId),
			payload: { identityIds: [keptId, mergedId] as [string, string] },
		};
		const id = await openReviewItem(ctx.db, at, question);
		expect.assert(id);
		const before = await getReviewRow(ctx.db, id);
		const prior = await history();
		const { mergeId, updatedAt } = await mergeIdentities(ctx, saved.id, keptId, mergedId, "owner");
		expect.assert(mergeId);
		const resolved = {
			...before,
			status: "resolved",
			resolved_at: updatedAt,
			resolution_json: JSON.stringify({ answer: "merged", keptId: saved.id, mergeId }),
		};
		expect(await reviews()).toEqual([resolved]);
		const merged = await history();
		expect(merged).toEqual([
			...prior,
			expect.objectContaining({
				group_id: mergeId,
				action: "merge_identity",
				entity_type: "merge",
				entity_id: mergedId,
				after_json: null,
			}),
			expect.objectContaining({
				group_id: mergeId,
				action: "merge_identity",
				entity_type: "person",
				entity_id: saved.id,
			}),
		]);
		const snapshot = merged.at(-1)?.after_json;
		expect.assert(snapshot);
		expect(JSON.parse(snapshot).reviewChanges).toEqual([{ before, after: null }]);

		const resolution_json =
			reason === "missing resolution"
				? null
				: reason === "different answer"
					? JSON.stringify({ answer: "different", mergeId })
					: '{"by":"owner"}';
		if (reason === "later dismissal") {
			expect(await openReviewItem(ctx.db, later, question, { reopen: true })).toBe(id);
			await answerReviewItem(
				{ ...ctx, now: () => new Date(later) },
				id,
				{ action: "dismiss" },
				"owner",
			);
		} else {
			// Restore accepts nullable resolutions and older answer objects verbatim.
			await ctx.db
				.updateTable("review_item")
				.set({ resolution_json })
				.where("id", "=", id)
				.execute();
		}
		await undoMergeIdentities(ctx, saved.id, mergedId, "owner", updatedAt, mergeId);
		expect(await reviews()).toEqual([
			reason === "later dismissal"
				? { ...before, status: "dismissed", created_at: later, resolved_at: later, resolution_json }
				: { ...resolved, resolution_json },
		]);
		const log = await history();
		expect(log).toEqual([
			...merged,
			expect.objectContaining({
				action: "unmerge_identity",
				entity_type: "merge",
				entity_id: mergedId,
				after_json: null,
			}),
			expect.objectContaining({
				action: "unmerge_identity",
				entity_type: "person",
				entity_id: saved.id,
				group_id: log.at(-2)?.group_id,
				after_json: JSON.stringify({ keptId, mergedId, mergeId }),
			}),
		]);
	},
);
