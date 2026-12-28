import type { Updateable } from "kysely";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { person } from "../../../test/helpers/people.ts";
import {
	createTestRuntime,
	TEST_DIALECT,
	type TestRuntime,
} from "../../../test/helpers/runtime.ts";
import { Hold, readsTable } from "../../../test/helpers/staging.ts";
import { newId } from "../../shared/ids.ts";
import { reviewSubject as key } from "../../shared/review.ts";
import type { AppContext } from "../context.ts";
import type { ReviewItemTable } from "../db/schema.ts";
import { mergePeople, undoMergePeople } from "./merge.ts";
import { savePerson } from "./people.ts";
import { askReviewItem, getReviewRow, openReviewItem, reviewPayload } from "./review.ts";
import { answerReviewItem } from "./review-actions.ts";

const at = "2026-05-01T12:00:00.000Z";
let runtime: TestRuntime;
let ctx: AppContext;
const names = new Map<string, string>();
beforeEach(async () => {
	names.clear();
	runtime = await createTestRuntime({}, { now: () => new Date(at) });
	ctx = runtime.ctx;
});
afterEach(async () => {
	await runtime.dispose();
});

async function add(latin: string) {
	const { id } = await savePerson(
		ctx,
		null,
		{ edit: person({ latin }), baseUpdatedAt: null },
		"owner",
	);
	names.set(id, latin);
	return id;
}
const named = (text: string) => {
	let result = text;
	for (const [id, name] of names) result = result.replaceAll(id, name);
	return result;
};
async function pair(a: string, b: string) {
	const id = await openReviewItem(ctx.db, at, {
		kind: "duplicate_person",
		subjectKey: key.duplicatePair(a, b),
		personId: a,
		payload: { scope: "pair", personIds: [a, b], reasons: ["email"], faceSimilarity: null },
	});
	expect.assert(id);
	return id;
}
async function listedPair(id: string) {
	const payload = reviewPayload(await getReviewRow(ctx.db, id), "duplicate_person");
	expect.assert(payload.scope === "pair");
	return payload.personIds;
}
async function state(id: string) {
	const row = await getReviewRow(ctx.db, id);
	const payload = JSON.parse(row.payload_json) as { personIds?: string[] };
	return {
		status: row.status,
		resolution: row.resolution_json ? JSON.parse(named(row.resolution_json)) : null,
		personIds: payload.personIds?.map(named),
	};
}

type Operation = "move" | "collapse" | "undo";
type Action = "different" | "dismiss";
const resolutionOf = (action: Action) =>
	action === "different" ? { answer: "different" } : { by: "owner" };

/** Holds the merge or undo right after it read the pair questions it will rewrite. */
function readsQuestions(node: Parameters<ReturnType<typeof readsTable>>[0]) {
	return readsTable("review_item")(node) && JSON.stringify(node).includes("originalPersonIds");
}

async function race(operation: Operation, action: Action) {
	const ann = await add("Ann Race");
	const ben = await add("Ben Race");
	const cal = await add("Cal Race");
	const question = await pair(ann, ben);
	if (operation === "undo") await mergePeople(ctx, cal, ben, "owner");
	const hold = new Hold(readsQuestions);
	const paused: AppContext = { ...ctx, db: ctx.db.withPlugin(hold) };
	const running =
		operation === "move"
			? mergePeople(paused, cal, ben, "owner")
			: operation === "collapse"
				? mergePeople(paused, ann, ben, "owner")
				: undoMergePeople(paused, ben, "owner");
	running.catch(() => {});
	await hold.reached;
	const answering = answerReviewItem(ctx, question, { action }, "owner");
	answering.catch(() => {});
	await new Promise((resolve) => setTimeout(resolve, 500));
	hold.release();
	const [operated, answered] = await Promise.allSettled([running, answering]);
	const final = await state(question);
	return { ben, question, operated, answered, final };
}

describe("R22-A: a Different or Dismiss answer racing a merge or undo from another window", () => {
	it.each([
		["move", "different"],
		["move", "dismiss"],
		["collapse", "different"],
		["undo", "different"],
		["undo", "dismiss"],
	] as const)(
		"R22-A (%s, %s): an answer reported as saved is still there after the other window's change commits",
		async (operation, action) => {
			const { operated, answered, final, ben, question } = await race(operation, action);
			expect(operated.status).toBe("fulfilled");
			if (answered.status === "fulfilled")
				expect
					.soft({ status: final.status, resolution: final.resolution })
					.toEqual({ status: "dismissed", resolution: resolutionOf(action) });
			else
				expect(answered.reason).toMatchObject({
					code: "conflict",
				});
			if (operation === "collapse" && answered.status === "fulfilled") {
				// Undoing the merge then asks the question the owner already answered.
				await undoMergePeople(ctx, ben, "owner");
				const after = await state(question);
				expect.soft(after.status, "after undoing the merge").toBe("dismissed");
			}
		},
	);

	it("R22-A-control: answering before the merge starts keeps the answer through merge and undo", async () => {
		const ann = await add("Ann Race");
		const ben = await add("Ben Race");
		const cal = await add("Cal Race");
		const question = await pair(ann, ben);
		await answerReviewItem(ctx, question, { action: "different" }, "owner");
		await mergePeople(ctx, cal, ben, "owner");
		expect((await state(question)).status).toBe("dismissed");
		await undoMergePeople(ctx, ben, "owner");
		expect(await state(question)).toMatchObject({
			status: "dismissed",
			resolution: { answer: "different" },
		});
	});

	it("R22-A-control: answering after the merge commits is refused or applies to the moved pair", async () => {
		const ann = await add("Ann Race");
		const ben = await add("Ben Race");
		const cal = await add("Cal Race");
		const question = await pair(ann, ben);
		await mergePeople(ctx, cal, ben, "owner");
		await answerReviewItem(ctx, question, { action: "different" }, "owner");
		expect(await state(question)).toMatchObject({
			status: "dismissed",
			resolution: { answer: "different" },
			personIds: ["Ann Race", "Cal Race"],
		});
	});
});

describe("R22-A2: an answer sent from a page loaded before another window's undo", () => {
	it("R22-A2: Different clicked on Ann/Cal after an undo moved the question back to Ann/Ben is refused, not recorded for Ann/Ben", async () => {
		const ann = await add("Ann Stale");
		const ben = await add("Ben Stale");
		const cal = await add("Cal Stale");
		const question = await pair(ann, ben);
		await mergePeople(ctx, cal, ben, "owner");
		const shown = await listedPair(question);
		await undoMergePeople(ctx, ben, "owner"); // another window
		const answered = await answerReviewItem(
			ctx,
			question,
			{ action: "different", personIds: shown },
			"owner",
		).then(
			() => "saved",
			(error: { message?: string }) => error.message,
		);
		const final = await state(question);
		const rescan = async (a: string, b: string) =>
			(
				await askReviewItem(
					ctx.db,
					at,
					{
						kind: "duplicate_person",
						subjectKey: key.duplicatePair(a, b),
						personId: a,
						payload: { scope: "pair", personIds: [a, b], reasons: ["email"], faceSimilarity: null },
					},
					{ activePair: true },
				)
			).asked;
		await rescan(ann, ben);
		await rescan(ann, cal);
		expect.soft(answered).toBe("These contacts changed. Reload before answering.");
		expect.soft(final).toMatchObject({ status: "open", personIds: ["Ann Stale", "Ben Stale"] });
	});
});

async function records() {
	return {
		people: await ctx.db.selectFrom("person").selectAll().orderBy("id").execute(),
		log: await ctx.db.selectFrom("change_log").selectAll().orderBy("id").execute(),
	};
}

describe("answers to the pair shown in Review", () => {
	for (const operation of ["merge", "undo"] as const) {
		it.each(["different", "dismiss", "merge"] as const)(
			`refuses %s without writes when another window changed the pair by ${operation}`,
			async (action) => {
				const ann = await add("Ann");
				const dee = await add("Dee");
				const eve = await add("Eve");
				const question = await pair(ann, dee);
				if (operation === "undo") await mergePeople(ctx, eve, dee, "owner");
				const personIds = await listedPair(question);
				if (operation === "undo") await undoMergePeople(ctx, dee, "owner");
				else await mergePeople(ctx, eve, dee, "owner");
				const current = await getReviewRow(ctx.db, question);
				const before = await records();
				const answer =
					action === "merge" ? { action, personIds, keepPersonId: ann } : { action, personIds };
				await expect(answerReviewItem(ctx, question, answer, "owner")).rejects.toMatchObject({
					code: "conflict",
					message: "These contacts changed. Reload before answering.",
				});
				expect(await getReviewRow(ctx.db, question)).toEqual(current);
				expect(await state(question)).toEqual({
					status: "open",
					resolution: null,
					personIds: ["Ann", operation === "undo" ? "Dee" : "Eve"],
				});
				expect(await records()).toEqual(before);
			},
		);
	}

	it("accepts the same pair in reverse order", async () => {
		const ann = await add("Ann");
		const dee = await add("Dee");
		const question = await pair(ann, dee);
		await answerReviewItem(ctx, question, { action: "different", personIds: [dee, ann] }, "owner");
		expect(await state(question)).toEqual({
			status: "dismissed",
			resolution: { answer: "different" },
			personIds: ["Ann", "Dee"],
		});
	});

	it("rejects personIds on a duplicate card question", async () => {
		const ann = await add("Ann");
		const dee = await add("Dee");
		const question = await openReviewItem(ctx.db, at, {
			kind: "duplicate_person",
			subjectKey: key.duplicateCard(newId()),
			payload: { scope: "card", candidates: [] },
		});
		expect.assert(question);
		await expect(
			answerReviewItem(ctx, question, { action: "dismiss", personIds: [ann, dee] }, "owner"),
		).rejects.toMatchObject({
			status: 400,
			code: "bad_request",
			message: expect.stringContaining("personIds"),
		});
		expect((await state(question)).status).toBe("open");
	});

	it.each(["merged", "replaced"])(
		"reports an already answered question when %s",
		async (reason) => {
			const ann = await add("Ann");
			const dee = await add("Dee");
			const eve = await add("Eve");
			const question = await pair(ann, dee);
			if (reason === "replaced") await pair(ann, eve);
			await mergePeople(ctx, reason === "merged" ? ann : eve, dee, "owner");
			await expect(
				answerReviewItem(ctx, question, { action: "dismiss", personIds: [dee, eve] }, "owner"),
			).rejects.toMatchObject({
				status: 409,
				code: "conflict",
				message: "This question is already answered",
			});
		},
	);
});

// A standalone Postgres statement can bypass the installation's writer lock.
// A move vacates the key first. A collapse writes the final row directly.
// Every column the merge or undo read is checked, each on its own.
const outsideChanges = {
	answer: () => ({
		resolution_json: JSON.stringify({ by: "owner" }),
		status: "dismissed",
		resolved_at: at,
	}),
	status: () => ({ status: "dismissed" }),
	resolution: () => ({ resolution_json: JSON.stringify({ by: "owner" }) }),
	payload: (row: ReviewItemTable) => ({
		payload_json: JSON.stringify({ ...JSON.parse(row.payload_json), reasons: ["phone"] }),
	}),
	contact: (_row: ReviewItemTable, other: string) => ({ person_id: other }),
	key: (row: ReviewItemTable) => ({ subject_key: `${row.subject_key}:outside` }),
} satisfies Record<string, (row: ReviewItemTable, other: string) => Updateable<ReviewItemTable>>;

describe.runIf(TEST_DIALECT === "postgres").each(Object.keys(outsideChanges))(
	"an outside writer changes the question's %s during reconciliation",
	(change) => {
		it.each(["move", "collapse", "undo"])("rolls back %s", async (operation) => {
			const ann = await add("Ann");
			const dee = await add("Dee");
			const eve = await add("Eve");
			const question = await pair(ann, dee);
			if (operation === "undo") await mergePeople(ctx, eve, dee, "owner");
			const row = await getReviewRow(ctx.db, question);
			const before = await records();
			const hold = new Hold(readsQuestions);
			const paused = { ...ctx, db: ctx.db.withPlugin(hold) };
			const running =
				operation === "undo"
					? undoMergePeople(paused, dee, "owner")
					: mergePeople(paused, operation === "move" ? eve : ann, dee, "owner");
			const changed = outsideChanges[change as keyof typeof outsideChanges](row, eve);
			await hold.reached;
			try {
				await ctx.db.updateTable("review_item").set(changed).where("id", "=", question).execute();
			} finally {
				hold.release();
			}
			await expect(running).rejects.toMatchObject({
				code: "conflict",
				message: expect.stringContaining("duplicate question"),
			});
			expect(await getReviewRow(ctx.db, question)).toEqual({ ...row, ...changed });
			expect(await records()).toEqual(before);
		});
	},
);
