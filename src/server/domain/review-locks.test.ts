import { describe, expect, it, onTestFinished } from "vitest";
import { draft, draftIdentity, relationship } from "../../../test/helpers/drafts.ts";
import { embedding, insertFace } from "../../../test/helpers/faces.ts";
import { googleLeaseFixture } from "../../../test/helpers/google-lease.ts";
import { renderTestCard } from "../../../test/helpers/images.ts";
import { legacyPersonMerge } from "../../../test/helpers/legacy-merge.ts";
import { identity, person } from "../../../test/helpers/people.ts";
import { createTestRuntime, TEST_DIALECT } from "../../../test/helpers/runtime.ts";
import { Hold, readsTable } from "../../../test/helpers/staging.ts";
import { editFromDetail } from "../../shared/edit.ts";
import { newId } from "../../shared/ids.ts";
import { reviewSubject as key } from "../../shared/review.ts";
import { type ReviewAnswer, reviewAnswerSchema } from "../../shared/review-answer.ts";
import type { AppContext } from "../context.ts";
import type { ReviewItemTable } from "../db/schema.ts";
import { createCard } from "./cards.ts";
import { confirmCard } from "./confirm.ts";
import { suggestForFace } from "./faces.ts";
import { deleteCard, deletePerson } from "./lifecycle.ts";
import { mergeIdentities, mergePeople, undoMergeIdentities, undoMergePeople } from "./merge.ts";
import { getPerson, savePerson } from "./people.ts";
import {
	getReviewRow,
	openReviewItem,
	reviewPayload,
	toReviewItem,
	updateReviewRow,
} from "./review.ts";
import { answerReviewItem, listReviewWithContext } from "./review-actions.ts";

const actor = "owner";
const tags = [{ name: "Ceramics", category: "industry" as const }];
const changed = {
	code: "conflict",
	status: 409,
	message: "These contacts changed. Reload before answering.",
};
const readsReview = readsTable("review_item");
const reading = (value: string) =>
	new Hold((node) => readsReview(node) && JSON.stringify(node).includes(value));
// The mover's own read: open questions of the merged contact, or ones that name them in a payload.
const moving = (mergedId: string) => reading(`%\\"${mergedId}\\"%`);
const paused = (ctx: AppContext, hold: Hold) => ({ ...ctx, db: ctx.db.withPlugin(hold) });

async function setup(...titles: string[]) {
	const runtime = await createTestRuntime();
	onTestFinished(() => runtime.dispose());
	const { ctx } = runtime;
	const { db } = ctx;
	const at = ctx.now().toISOString();
	const identities = titles.map((latin) => identity({ latin: "Cedar" }, [{ latin }]));
	const add = (edit: ReturnType<typeof person>) =>
		savePerson(ctx, null, { edit, baseUpdatedAt: null }, actor);
	const ana = await add(person({ latin: "Ana" }, { identities }));
	const ben = await add(person({ latin: "Ben" }));
	const merge = (context = ctx) => mergePeople(context, ben.id, ana.id, actor);
	const undo = (context = ctx) => undoMergePeople(context, ana.id, actor);
	const suggest = () =>
		openReviewItem(db, at, {
			kind: "tag_suggestion",
			personId: ana.id,
			subjectKey: key.tagSuggestion(ana.id),
			payload: { tags },
		});
	return { ctx, db, at, ana, ben, merge, undo, suggest };
}

// Stop at the request's first read. Owner resolution now happens under the
// lock, so waiting for undo there would block both writers.
async function raceAnswer(
	ctx: AppContext,
	id: string,
	answer: ReviewAnswer,
	change: () => Promise<unknown>,
) {
	const page = await listReviewWithContext(ctx.db, { status: "open", limit: 100 });
	const item = page.items.find((item) => item.id === id);
	expect.assert(item);
	const { revision } = item;
	const hold = reading(id);
	const answering = answerReviewItem(paused(ctx, hold), id, answer, actor);
	await hold.reached;
	try {
		await change();
	} finally {
		hold.release();
	}
	await expect(answering).rejects.toMatchObject(changed);
	const current = await getReviewRow(ctx.db, id);
	expect(current.status).toBe("open");

	// A second client saw the same question, but its request arrives after the change.
	const delayed = reviewAnswerSchema.parse({ ...answer, revision });
	await expect(answerReviewItem(ctx, id, delayed, actor)).rejects.toMatchObject({
		code: "conflict",
		details: { reason: "review_changed" },
	});
	expect(await getReviewRow(ctx.db, id)).toEqual(current);
}

it("checks the listed revision under the writer lock when undo races tag acceptance", async () => {
	const { ctx, db, merge, undo, suggest } = await setup();
	const id = await suggest();
	expect.assert(id);
	await merge();
	const { revision } = toReviewItem(await getReviewRow(db, id));
	const hold = reading(id);
	const pending = answerReviewItem(
		paused(ctx, hold),
		id,
		{ action: "accept_tags", tags, revision },
		actor,
	);
	await hold.reached;
	try {
		await undo();
	} finally {
		hold.release();
	}
	await expect(pending).rejects.toMatchObject({
		code: "conflict",
		details: { reason: "review_changed" },
	});
	expect(await db.selectFrom("person_tag").selectAll().execute()).toEqual([]);
});

it("accepting tags during undo never tags the former keeper", async () => {
	const { ctx, db, ana, merge, undo, suggest } = await setup();
	const id = await suggest();
	expect.assert(id);
	await merge();
	await raceAnswer(ctx, id, { action: "accept_tags", tags }, undo);
	expect((await getReviewRow(db, id)).person_id).toBe(ana.id);
	expect(await db.selectFrom("person_tag").selectAll().execute()).toEqual([]);
	expect(await db.selectFrom("tag").selectAll().execute()).toEqual([]);
});

it("accepting tags refuses a refreshed suggestion even when the chosen tag remains", async () => {
	const { ctx, db, ana, at, suggest } = await setup();
	const id = await suggest();
	expect.assert(id);
	await raceAnswer(ctx, id, { action: "accept_tags", tags }, () =>
		openReviewItem(db, at, {
			kind: "tag_suggestion",
			personId: ana.id,
			subjectKey: key.tagSuggestion(ana.id),
			payload: { tags: [...tags, { name: "Pottery", category: "custom" }] },
		}),
	);
	expect(await db.selectFrom("tag").selectAll().execute()).toEqual([]);
});

it("a suggestion refresh cannot overwrite a dismissal committed after its read", async () => {
	const { ctx, db, suggest, ana } = await setup();
	const id = await suggest();
	expect.assert(id);
	const hold = reading(key.tagSuggestion(ana.id));
	const refreshing = openReviewItem(db.withPlugin(hold), ctx.now().toISOString(), {
		kind: "tag_suggestion",
		personId: ana.id,
		subjectKey: key.tagSuggestion(ana.id),
		payload: { tags },
	});
	await hold.reached;
	try {
		await answerReviewItem(ctx, id, { action: "dismiss" }, actor);
	} finally {
		hold.release();
	}
	await expect(refreshing).rejects.toMatchObject(changed);
	expect((await getReviewRow(db, id)).status).toBe("dismissed");
});

it("undo keeps a successful dismissal closed", async () => {
	const { ctx, db, merge, undo, suggest } = await setup();
	const id = await suggest();
	expect.assert(id);
	await merge();
	await answerReviewItem(ctx, id, { action: "dismiss" }, actor);
	const dismissed = await getReviewRow(db, id);
	await undo();
	expect(dismissed.status).toBe("dismissed");
	expect(await getReviewRow(db, id)).toEqual(dismissed);
});

it.each(["checked", "dismiss"] as const)(
	"refuses %s when undo changes only the field question's owner",
	async (action) => {
		const { ctx, db, at, ana, merge, undo } = await setup();
		const id = await openReviewItem(db, at, {
			kind: "field_uncertain",
			subjectKey: key.fieldUncertain(newId()),
			personId: ana.id,
			payload: { fields: [{ path: "person.name.latin", value: "Ana", reason: "blurred" }] },
		});
		expect.assert(id);
		await merge();
		await raceAnswer(ctx, id, { action }, undo);
		expect((await getReviewRow(db, id)).person_id).toBe(ana.id);
	},
);

it("dismissing a duplicate card refuses a changed candidate list", async () => {
	const { ctx, db, at, ana, merge } = await setup();
	const id = await openReviewItem(db, at, {
		kind: "duplicate_person",
		subjectKey: key.duplicateCard(newId()),
		payload: {
			scope: "card",
			candidates: [{ personId: ana.id, reasons: ["email"], faceSimilarity: null, score: 1 }],
		},
	});
	expect.assert(id);
	await raceAnswer(ctx, id, { action: "dismiss" }, merge);
});

async function faceQuestion() {
	const data = await setup();
	const { ctx, db, at, ana } = data;
	const vector = embedding({ 1: 1 });
	await insertFace(ctx, vector, { personId: ana.id });
	const faceId = await insertFace(ctx, vector);
	await suggestForFace(db, at, faceId);
	const { id } = await db
		.selectFrom("review_item")
		.select("id")
		.where("subject_key", "=", key.faceMatch(faceId))
		.executeTakeFirstOrThrow();
	return { ...data, id, faceId, vector };
}

it("rejecting the offered face matches keeps new candidates open", async () => {
	const { ctx, ben, vector, id } = await faceQuestion();
	await insertFace(ctx, vector, { personId: ben.id });
	const { item } = await answerReviewItem(ctx, id, { action: "reject_face" }, actor);
	expect(item).toMatchObject({
		id,
		status: "open",
		payload: { candidates: [{ personId: ben.id }] },
	});
});

it.each(["assign_face", "reject_face"] as const)(
	"refuses %s after undo changes the shortlist",
	async (action) => {
		const { ctx, db, ben, merge, undo, faceId, id } = await faceQuestion();
		await merge();
		await raceAnswer(
			ctx,
			id,
			action === "assign_face" ? { action, personId: ben.id } : { action },
			undo,
		);
		expect(await db.selectFrom("face_rejection").selectAll().execute()).toEqual([]);
		expect(
			await db.selectFrom("face").select("person_id").where("id", "=", faceId).executeTakeFirst(),
		).toEqual({ person_id: null });
	},
);

async function titleQuestion(afterMerge = false) {
	const data = await setup("Director");
	const { ctx, db, ana } = data;
	const role = ana.identities[0];
	expect.assert(role);
	if (afterMerge) await data.merge();
	const cardId = (await createCard(ctx, { front: await renderTestCard() })).id;
	const owner = afterMerge ? data.ben.id : ana.id;
	const {
		reviewItemIds: [id],
	} = await confirmCard(
		ctx,
		cardId,
		{
			draft: draft({}, [
				draftIdentity({ latin: "Cedar" }, [{ latin: "Chief" }], { identityId: role.id }),
			]),
			personId: owner,
			baseUpdatedAt: null,
			faceIds: [],
			isSelf: false,
			relationship: relationship(),
		},
		actor,
	);
	expect.assert(id);
	const listed = async () => {
		const item = (
			await listReviewWithContext(db, { status: "open", kind: "title_history", limit: 10 })
		).items.find((row) => row.id === id);
		expect.assert(item);
		return item;
	};
	return { ...data, id, ana: await getPerson(db, ana.id), listed };
}

it("ignores the internal refresh marker in the revision of an unchanged title question", async () => {
	const { ctx, db, id, at, listed } = await titleQuestion();
	const row = await getReviewRow(db, id);
	const { revision } = await listed();
	await openReviewItem(db, at, {
		kind: "title_history",
		subjectKey: row.subject_key,
		cardId: row.card_id,
		personId: row.person_id,
		payload: reviewPayload(row, "title_history"),
	});
	const refreshed = await listed();
	expect(reviewPayload(await getReviewRow(db, id), "title_history").revision).toEqual(
		expect.any(String),
	);
	expect(refreshed.revision).toBe(revision);
	const { item } = await answerReviewItem(
		ctx,
		id,
		{ action: "title_history", decision: "keep_all", revision },
		actor,
	);
	expect(item.revision).not.toBe(revision);
});

it("refreshes a title renamed between the first answer read and the writer lock", async () => {
	const { ctx, db, id, ana, listed } = await titleQuestion();
	const row = await getReviewRow(db, id);
	const { revision } = await listed();
	const hold = reading(id);
	const answer = { action: "title_history", decision: "card_is_newer" } as const;
	const pending = answerReviewItem(paused(ctx, hold), id, { ...answer, revision }, actor);
	await hold.reached;
	try {
		const edit = editFromDetail(ana);
		const title = edit.identities[0]?.titles[0];
		expect.assert(title);
		title.title.latin = "President";
		await savePerson(ctx, ana.id, { edit, baseUpdatedAt: ana.updatedAt }, actor);
	} finally {
		hold.release();
	}
	await expect(pending).rejects.toMatchObject({
		code: "conflict",
		details: { reason: "review_changed" },
	});
	expect(await getReviewRow(db, id)).toEqual(row);
	const fresh = await listed();
	expect(fresh.payload).toMatchObject({ notOnCard: [{ title: { latin: "President" } }] });
	expect(fresh.revision).not.toBe(revision);
	const retried = await answerReviewItem(ctx, id, { ...answer, revision: fresh.revision }, actor);
	expect(retried.item.status).toBe("resolved");
});

it.each(["title_history", "dismiss"] as const)(
	"reports review_changed when a title question is erased before the writer lock (%s)",
	async (action) => {
		const { ctx, db, id, ana, listed } = await titleQuestion();
		const { revision } = await listed();
		const hold = reading(id);
		const answer =
			action === "dismiss"
				? { action, revision }
				: { action, decision: "keep_all" as const, revision };
		const pending = answerReviewItem(paused(ctx, hold), id, answer, actor);
		await hold.reached;
		try {
			await deletePerson(ctx, ana.id, { deleteCards: true }, actor);
		} finally {
			hold.release();
		}
		await expect(pending).rejects.toMatchObject({
			code: "conflict",
			details: { reason: "review_changed" },
		});
		await expect(getReviewRow(db, id)).rejects.toMatchObject({ code: "not_found" });
	},
);

it("reports review_changed when the card disappears during a guarded dismissal", async () => {
	const { ctx, db, at, ana } = await setup();
	const cardId = (await createCard(ctx, { front: await renderTestCard() })).id;
	const id = await openReviewItem(db, at, {
		kind: "duplicate_person",
		cardId,
		subjectKey: key.duplicateCard(cardId),
		payload: {
			scope: "card",
			candidates: [{ personId: ana.id, reasons: ["email"], faceSimilarity: null, score: 1 }],
		},
	});
	expect.assert(id);
	const { revision } = toReviewItem(await getReviewRow(db, id));
	const hold = reading(id);
	const pending = answerReviewItem(paused(ctx, hold), id, { action: "dismiss", revision }, actor);
	await hold.reached;
	try {
		await deleteCard(ctx, cardId, actor);
	} finally {
		hold.release();
	}
	await expect(pending).rejects.toMatchObject({
		code: "conflict",
		details: { reason: "review_changed" },
	});
	expect((await listReviewWithContext(db, { status: "open", limit: 10 })).items).toEqual([]);
});

it("a title answer cannot change the role returned by undo", async () => {
	const { ctx, db, id, merge, undo } = await titleQuestion();
	const before = await db.selectFrom("identity_title").selectAll().orderBy("id").execute();
	await merge();
	await raceAnswer(ctx, id, { action: "title_history", decision: "card_is_newer" }, undo);
	expect(await db.selectFrom("identity_title").selectAll().orderBy("id").execute()).toEqual(before);
});

async function roleQuestion() {
	const { ctx, db, at, ana } = await setup("Chair", "Lead", "Director");
	const [a, b, c] = ana.identities.map((role) => role.id);
	expect.assert(a && b && c);
	const id = await openReviewItem(db, at, {
		kind: "duplicate_role",
		subjectKey: key.duplicateRole(b, c),
		personId: ana.id,
		payload: { identityIds: [b, c] },
	});
	expect.assert(id);
	await mergeIdentities(ctx, ana.id, a, b, actor);
	const undo = (context = ctx) => undoMergeIdentities(context, ana.id, b, actor);
	return { ctx, id, undo };
}

it("dismissing a role comparison refuses a pair changed by role undo", async () => {
	const { ctx, id, undo } = await roleQuestion();
	await raceAnswer(ctx, id, { action: "dismiss" }, undo);
});

// The guarded write is the last check against a statement that skipped the
// writer lock: a row that differs from the read in any column is refused.
type ReviewPatch = (ids: { ben: string; card: string }) => Partial<ReviewItemTable>;
const later = "2030-01-01T00:00:00.000Z";
it.each<[string, ReviewPatch, ReviewPatch?]>([
	["kind", () => ({ kind: "duplicate_role" })],
	["status", () => ({ status: "dismissed" })],
	["subject", () => ({ subject_key: "tag_suggestion:elsewhere" })],
	["owner", ({ ben }) => ({ person_id: ben })],
	["missing owner", ({ ben }) => ({ person_id: ben }), () => ({ person_id: null })],
	["card", ({ card }) => ({ card_id: card })],
	["detached card", () => ({ card_id: null }), ({ card }) => ({ card_id: card })],
	["payload", () => ({ payload_json: JSON.stringify({ tags: [] }) })],
	["resolution", () => ({ resolution_json: "{}" })],
	["creation time", () => ({ created_at: later })],
	["resolution time", () => ({ resolved_at: later })],
])("a question write refuses a row whose %s changed after the read", async (_, change, first) => {
	const { ctx, db, ben, suggest } = await setup();
	const id = await suggest();
	expect.assert(id);
	const ids = { ben: ben.id, card: (await createCard(ctx, { front: await renderTestCard() })).id };
	const edit = (patch: Partial<ReviewItemTable>) =>
		db.updateTable("review_item").set(patch).where("id", "=", id).execute();
	if (first) await edit(first(ids));
	const read = await getReviewRow(db, id);
	await edit(change(ids));
	const current = await getReviewRow(db, id);
	expect(toReviewItem(current).revision).not.toBe(toReviewItem(read).revision);
	await expect(
		updateReviewRow(db, read, { subject_key: "tag_suggestion:written" }),
	).rejects.toMatchObject(changed);
	expect(await getReviewRow(db, id)).toEqual(current);
});

it("undo leaves a moved question that now belongs to someone else", async () => {
	const { ctx, db, ben, merge, undo, suggest } = await setup();
	const id = await suggest();
	expect.assert(id);
	await merge();
	const moved = await getReviewRow(db, id);
	expect(moved.person_id).toBe(ben.id);
	const cara = await savePerson(
		ctx,
		null,
		{ edit: person({ latin: "Cara" }), baseUpdatedAt: null },
		actor,
	);
	await db.updateTable("review_item").set({ person_id: cara.id }).where("id", "=", id).execute();
	await undo();
	expect(await getReviewRow(db, id)).toEqual({ ...moved, person_id: cara.id });
});

// Postgres allows standalone statements past the advisory lock. SQLite
// serializes the connection and cannot commit a second writer here.
const dismissed = {
	status: "dismissed",
	resolution_json: JSON.stringify({ by: actor }),
	resolved_at: "2026-05-01T12:00:00.000Z",
} as const;

async function outsideDismissal(
	ctx: AppContext,
	id: string,
	hold: Hold,
	run: (context: AppContext) => Promise<unknown>,
) {
	const { db } = ctx;
	const before = await getReviewRow(db, id);
	const people = () => db.selectFrom("person").selectAll().orderBy("id").execute();
	const original = await people();
	const running = run(paused(ctx, hold));
	await hold.reached;
	try {
		await db.updateTable("review_item").set(dismissed).where("id", "=", id).execute();
	} finally {
		hold.release();
	}
	await expect(running).rejects.toMatchObject(changed);
	expect(await getReviewRow(db, id)).toEqual({ ...before, ...dismissed });
	expect(await people()).toEqual(original);
}

describe.runIf(TEST_DIALECT === "postgres")(
	"an answer commits while a writer holds a question",
	() => {
		it("a dismissal started during undo must wait and refuse the changed owner", async () => {
			const { ctx, db, ana, merge, undo, suggest } = await setup();
			const id = await suggest();
			expect.assert(id);
			await merge();
			const restore = reading(id);
			const restoring = undo(paused(ctx, restore));
			await restore.reached;
			const answer = reading(id);
			const answering = answerReviewItem(paused(ctx, answer), id, { action: "dismiss" }, actor);
			await answer.reached;
			answer.release();
			restore.release();
			await Promise.all([restoring, expect(answering).rejects.toMatchObject(changed)]);
			expect(await getReviewRow(db, id)).toMatchObject({ status: "open", person_id: ana.id });
		});

		it.each(["move", "undo", "legacy undo"] as const)(
			"%s cannot overwrite a tag suggestion dismissed after the read",
			async (operation) => {
				const { ctx, db, ana, merge, undo, suggest } = await setup();
				const id = await suggest();
				expect.assert(id);
				if (operation !== "move") await merge();
				if (operation === "legacy undo") await legacyPersonMerge(db, ana.id, "before snapshots");
				await outsideDismissal(
					ctx,
					id,
					operation === "move" ? moving(ana.id) : reading(id),
					operation === "move" ? merge : undo,
				);
			},
		);

		it("a merge answer rolls back if the pair is dismissed after validation", async () => {
			const { ctx, db, at, ana, ben } = await setup();
			const id = await openReviewItem(db, at, {
				kind: "duplicate_person",
				personId: ana.id,
				subjectKey: key.duplicatePair(ana.id, ben.id),
				payload: {
					scope: "pair",
					personIds: [ana.id, ben.id],
					reasons: ["email"],
					faceSimilarity: null,
				},
			});
			expect.assert(id);
			await outsideDismissal(ctx, id, moving(ana.id), (context) =>
				answerReviewItem(context, id, { action: "merge", keepPersonId: ben.id }, actor),
			);
		});

		it("undo cannot retire a role comparison over a dismissal", async () => {
			const { ctx, ana } = await setup("Lead");
			const keeper = await savePerson(
				ctx,
				null,
				{
					edit: person(
						{ latin: "Cal" },
						{ identities: [identity({ latin: "Cedar" }, [{ latin: "Chair" }])] },
					),
					baseUpdatedAt: null,
				},
				actor,
			);
			const { roleReviewIds } = await mergePeople(ctx, keeper.id, ana.id, actor);
			const id = roleReviewIds?.[0];
			expect.assert(id);
			await outsideDismissal(ctx, id, reading("duplicate_role"), (context) =>
				undoMergePeople(context, ana.id, actor),
			);
		});

		it.each(["reject_face", "assign_face"] as const)(
			"%s rolls back when a dismissal wins after the locked read",
			async (action) => {
				const { ctx, db, ana, id, faceId } = await faceQuestion();
				const answer: ReviewAnswer =
					action === "reject_face" ? { action } : { action, personId: ana.id };
				await outsideDismissal(ctx, id, new Hold(readsTable("face")), (context) =>
					answerReviewItem(context, id, answer, actor),
				);
				expect(await db.selectFrom("face_rejection").selectAll().execute()).toEqual([]);
				expect(
					await db
						.selectFrom("face")
						.select("person_id")
						.where("id", "=", faceId)
						.executeTakeFirst(),
				).toEqual({ person_id: null });
			},
		);
		it("a lost tag answer rolls back the tag and its association", async () => {
			const { ctx, db, suggest } = await setup();
			const id = await suggest();
			expect.assert(id);
			await outsideDismissal(ctx, id, new Hold(readsTable("person")), (context) =>
				answerReviewItem(context, id, { action: "accept_tags", tags }, actor),
			);
			expect(await db.selectFrom("person_tag").selectAll().execute()).toEqual([]);
			expect(await db.selectFrom("tag").selectAll().execute()).toEqual([]);
		});

		it("role undo cannot reopen a comparison dismissed during restoration", async () => {
			const { ctx, id, undo } = await roleQuestion();
			await outsideDismissal(ctx, id, reading(id), undo);
		});

		it("title reconciliation cannot reopen a comparison dismissed during undo", async () => {
			const { ctx, id, undo } = await titleQuestion(true);
			await outsideDismissal(ctx, id, reading("title_history"), undo);
		});
	},
);

describe("Google answers", () => {
	const { fixture, add, link, send, receive, questions } = googleLeaseFixture();
	async function missing() {
		const { ctx, control } = fixture();
		const id = await add();
		await send();
		const { resource_name: resourceName } = await link(id);
		control.google.deleteContact(resourceName);
		await send();
		const [row] = await questions();
		expect.assert(row?.kind === "google_deleted");
		return { ctx, id, row, resourceName };
	}

	it("Stop cannot close a deletion question replaced during lookup", async () => {
		const { ctx, id, row, resourceName } = await missing();
		const hold = new Hold(readsTable("google_link"));
		const running = answerReviewItem(
			paused(ctx, hold),
			row.id,
			{ action: "google_deleted", decision: "stop", resourceName },
			actor,
		);
		await hold.reached;
		const payload_json = JSON.stringify({ resourceName: "people/replacement" });
		try {
			await ctx.db
				.updateTable("review_item")
				.set({ payload_json })
				.where("id", "=", row.id)
				.execute();
		} finally {
			hold.release();
		}
		await expect(running).rejects.toMatchObject({ code: "conflict" });
		expect(await link(id)).toMatchObject({ deleted_in_google: 0 });
		expect(await getReviewRow(ctx.db, row.id)).toEqual({ ...row, payload_json });
	});

	it.each(["google_update", "google_conflict", "google_merged"] as const)(
		"Decide later refuses a changed %s question",
		async (kind) => {
			const { ctx, control } = fixture();
			const id = await add();
			const keeper = await add(person({ latin: "Ben" }));
			await send();
			const name = (await link(id)).resource_name;
			if (kind === "google_merged") {
				await mergePeople(ctx, keeper, id, actor);
				await send();
			} else {
				control.google.edit(name, { biographies: [{ value: "Monday" }] });
				if (kind === "google_update") await receive();
				else {
					await ctx.db.updateTable("person").set({ note: "Friday" }).where("id", "=", id).execute();
					await send();
				}
			}
			const row = (await questions()).find((item) => item.kind === kind);
			expect.assert(row);
			const { hash, etag } = reviewPayload(row, kind);
			const answer: ReviewAnswer =
				kind === "google_merged"
					? { action: kind, decision: "later", hash }
					: { action: kind, decision: "later", hash, etag };
			const hold = reading(row.id);
			const running = answerReviewItem(paused(ctx, hold), row.id, answer, actor);
			await hold.reached;
			const payload_json = JSON.stringify({ ...JSON.parse(row.payload_json), deferred: true });
			try {
				await ctx.db
					.updateTable("review_item")
					.set({ payload_json })
					.where("id", "=", row.id)
					.execute();
			} finally {
				hold.release();
			}
			await expect(running).rejects.toMatchObject({ code: "conflict" });
			expect(await getReviewRow(ctx.db, row.id)).toEqual({ ...row, payload_json });
		},
	);

	it.runIf(TEST_DIALECT === "postgres")(
		"undo cannot restore a Google question over a newer answer",
		async () => {
			const { ctx, id, row } = await missing();
			const keeper = await add(person({ latin: "Ben" }));
			await mergePeople(ctx, keeper, id, actor);
			await outsideDismissal(ctx, row.id, reading(row.id), (context) =>
				undoMergePeople(context, id, actor),
			);
		},
	);
});
