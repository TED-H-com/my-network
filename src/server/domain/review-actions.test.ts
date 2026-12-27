import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { draft, draftIdentity, relationship, wangFirstCard } from "../../../test/helpers/drafts.ts";
import { runDuplicateScan } from "../../../test/helpers/duplicate-scan.ts";
import { embedding, insertFace } from "../../../test/helpers/faces.ts";
import { renderTestCard } from "../../../test/helpers/images.ts";
import { contact, person } from "../../../test/helpers/people.ts";
import { createTestRuntime, type TestRuntime } from "../../../test/helpers/runtime.ts";
import type { ConfirmRequest } from "../../shared/confirm.ts";
import type { PersonEdit } from "../../shared/edit.ts";
import type { CardDraft } from "../../shared/extraction.ts";
import { reviewSubject } from "../../shared/review.ts";
import type { AppContext } from "../context.ts";
import { createCard } from "./cards.ts";
import { confirmCard } from "./confirm.ts";
import { suggestForFace } from "./faces.ts";
import { mergePeople, undoMergePeople } from "./merge.ts";
import { getPerson, savePerson } from "./people.ts";
import { getReviewRow, openReviewItem, reviewQuerySchema } from "./review.ts";
import { answerReviewItem, listReviewWithContext } from "./review-actions.ts";

describe("answering the questions in the review list", () => {
	let runtime: TestRuntime;
	let ctx: AppContext;
	let clock: number;

	beforeEach(async () => {
		clock = Date.parse("2026-12-26T09:00:00.000Z");
		runtime = await createTestRuntime({}, { now: () => new Date(clock) });
		ctx = runtime.ctx;
	});
	afterEach(async () => {
		await runtime.dispose();
	});

	const at = () => new Date(clock).toISOString();
	const add = async (edit: PersonEdit) =>
		(await savePerson(ctx, null, { edit, baseUpdatedAt: null }, "owner")).id;
	const newCard = async () => (await createCard(ctx, { front: await renderTestCard() })).id;
	const request = (cardDraft: CardDraft, extra: Partial<ConfirmRequest> = {}): ConfirmRequest => ({
		draft: cardDraft,
		personId: null,
		baseUpdatedAt: null,
		isSelf: false,
		relationship: relationship(),
		faceIds: [],
		...extra,
	});
	const open = async (kind?: string) =>
		(await listReviewWithContext(ctx.db, reviewQuerySchema.parse({ kind }))).items;
	const status = async (id: string) => {
		const row = await getReviewRow(ctx.db, id);
		return [row.status, JSON.parse(row.resolution_json ?? "null")];
	};

	/** Two records of 趙六 that share a mobile number, and the question about them. */
	const duplicatePair = async () => {
		const first = await add(
			person({ local: "趙六" }, { contacts: [contact("mobile", "0911-000-111")] }),
		);
		const second = await add(
			person({ local: "趙六", latin: "Liu Zhao" }, { contacts: [contact("mobile", "0911000111")] }),
		);
		expect(await runDuplicateScan(ctx)).toMatchObject({ opened: 1 });
		const [item] = await open("duplicate_person");
		if (item === undefined) throw new Error("no duplicate question");
		return { first, second, itemId: item.id };
	};

	it("merges the pair into the record the owner keeps", async () => {
		const { first, second, itemId } = await duplicatePair();
		const bystander = await add(person({ local: "林小美" }));
		await expect(
			answerReviewItem(ctx, itemId, { action: "merge", keepPersonId: bystander }, "owner"),
		).rejects.toMatchObject({ code: "bad_request" });
		await expect(
			answerReviewItem(ctx, itemId, { action: "merge", keepPersonId: "no-such-id" }, "owner"),
		).rejects.toMatchObject({ code: "not_found" });

		const result = await answerReviewItem(
			ctx,
			itemId,
			{ action: "merge", keepPersonId: second },
			"owner",
		);
		expect(result.personId).toBe(second);
		expect(result.item.status).toBe("resolved");
		expect((await getPerson(ctx.db, first)).id).toBe(second);
		expect(await open()).toEqual([]);
		await expect(
			answerReviewItem(ctx, itemId, { action: "different" }, "owner"),
		).rejects.toMatchObject({ code: "conflict" });
		// The review page offers an undo bound to this merge.
		const { mergeId } = result.item;
		expect(mergeId).toEqual(expect.any(String));
		await expect(undoMergePeople(ctx, first, "owner", "another-merge")).rejects.toMatchObject({
			code: "conflict",
		});
		await undoMergePeople(ctx, first, "owner", mergeId);
		expect((await getPerson(ctx.db, first)).id).toBe(first);
	});

	it("keeps the first suggested record after refusing an unrelated answer", async () => {
		const { first, second, itemId } = await duplicatePair();
		await expect(
			answerReviewItem(ctx, itemId, { action: "checked" }, "owner"),
		).rejects.toMatchObject({ code: "bad_request" });
		const result = await answerReviewItem(
			ctx,
			itemId,
			{ action: "merge", keepPersonId: first },
			"owner",
		);
		expect(result.item.status).toBe("resolved");
		expect(result.personId).toBe(first);
		expect((await getPerson(ctx.db, second)).id).toBe(first);
	});

	it("closes a pair already united through a third contact without merging again", async () => {
		const { first, second, itemId } = await duplicatePair();
		const keptId = await add(person({ latin: "Liu Zhao" }));
		await mergePeople(ctx, keptId, first, "owner");
		const { mergeId } = await mergePeople(ctx, keptId, second, "owner");
		expect(await status(itemId)).toEqual(["resolved", { answer: "merged", keptId, mergeId }]);
		await expect(
			answerReviewItem(ctx, itemId, { action: "merge", keepPersonId: first }, "owner"),
		).rejects.toMatchObject({ code: "conflict" });
		expect(
			await ctx.db
				.selectFrom("change_log")
				.select("id")
				.where("entity_type", "=", "merge")
				.execute(),
		).toHaveLength(2);
	});

	it("requires an explicit Google decision even from the owner", async () => {
		const personId = await add(person({ local: "王大明" }));
		const name = (familyName: string) => ({ name: { entries: [{ familyName }] } });
		const id = await openReviewItem(ctx.db, at(), {
			kind: "google_conflict",
			personId,
			subjectKey: reviewSubject.googleConflict(personId),
			payload: {
				resourceName: "people/123",
				etag: "v2",
				hash: "abc",
				deferred: false,
				mine: name("王大明"),
				google: name("David Wang"),
			},
		});
		expect.assert(id);
		await expect(answerReviewItem(ctx, id, { action: "dismiss" }, "owner")).rejects.toMatchObject({
			code: "bad_request",
		});
		expect(await status(id)).toEqual(["open", null]);
	});

	it("dismisses an orphaned suggestion without creating tags", async () => {
		const tags = [{ name: "新竹", category: "region" as const }];
		const id = await openReviewItem(ctx.db, at(), {
			kind: "tag_suggestion",
			subjectKey: reviewSubject.tagSuggestion("gone"),
			payload: { tags },
		});
		expect.assert(id);
		const result = await answerReviewItem(ctx, id, { action: "accept_tags", tags }, "owner");
		expect(result.personId).toBeNull();
		expect(await status(id)).toEqual(["dismissed", { reason: "person_gone" }]);
		expect(await ctx.db.selectFrom("tag").selectAll().execute()).toEqual([]);
	});

	it("shows the crop or original when thumbnails are missing and omits missing face crops", async () => {
		const cardId = await newCard();
		await openReviewItem(ctx.db, at(), {
			kind: "field_uncertain",
			cardId,
			subjectKey: reviewSubject.fieldUncertain(cardId),
			payload: { fields: [{ path: "person.name.local", reason: "blurred", value: "王大明" }] },
		});
		const faceId = await insertFace(ctx, embedding({ 0: 1 }));
		await ctx.db.updateTable("face").set({ crop_sha: null }).where("id", "=", faceId).execute();
		const personId = await add(person({ local: "王大明" }));
		await openReviewItem(ctx.db, at(), {
			kind: "face_match",
			subjectKey: reviewSubject.faceMatch(faceId),
			payload: { faceId, candidates: [{ personId, similarity: 0.8 }] },
		});
		const image = await ctx.db
			.selectFrom("card_image")
			.selectAll()
			.where("card_id", "=", cardId)
			.executeTakeFirstOrThrow();
		for (const crop of [image.thumb_sha, null]) {
			await ctx.db
				.updateTable("card_image")
				.set({ thumb_sha: null, cropped_sha: crop })
				.where("id", "=", image.id)
				.execute();
			const list = await listReviewWithContext(ctx.db, reviewQuerySchema.parse({}));
			expect(list.cardThumbs).toEqual({ [cardId]: crop ?? image.original_sha });
			expect(list.faceCrops).toEqual({});
			expect(list.people[personId]?.name.local).toBe("王大明");
		}
	});

	it("keeps the review list usable with damaged stored match references", async () => {
		// Restore preserves payload_json verbatim. Keep valid references on the same page.
		const { first, second, itemId } = await duplicatePair();
		const faceId = await insertFace(ctx, embedding({ 0: 1 }));
		const match = await openReviewItem(ctx.db, at(), {
			kind: "face_match",
			subjectKey: reviewSubject.faceMatch(faceId),
			payload: { faceId, candidates: [{ personId: second, similarity: 0.9 }] },
		});
		expect.assert(match);
		const damage = (id: string, payload: unknown) =>
			ctx.db
				.updateTable("review_item")
				.set({ payload_json: JSON.stringify(payload) })
				.where("id", "=", id)
				.execute();
		await damage(itemId, { scope: "pair", personIds: [first, null] });
		await damage(match, { faceId: null });
		const list = () => listReviewWithContext(ctx.db, reviewQuerySchema.parse({}));
		expect((await list()).faceCrops).toEqual({});
		const cardId = await newCard();
		const card = await openReviewItem(ctx.db, at(), {
			kind: "duplicate_person",
			cardId,
			subjectKey: reviewSubject.duplicateCard(cardId),
			payload: { scope: "card", candidates: [] },
		});
		expect.assert(card);
		const third = await add(person({ local: "李明" }));
		await damage(card, { scope: "card", candidates: [null, { personId: third }] });
		await damage(match, { faceId, candidates: [null, { personId: second }] });
		const page = await list();
		expect(page.items).toHaveLength(3);
		expect(Object.keys(page.people).sort()).toEqual([first, second, third].sort());
		expect(page.faceCrops[faceId]).toBeTruthy();
	});

	it("remembers that two people are different and does not ask again", async () => {
		const { first, second, itemId } = await duplicatePair();
		const result = await answerReviewItem(ctx, itemId, { action: "different" }, "owner");
		expect(result).toMatchObject({ personId: null, item: { status: "dismissed" } });
		expect(await status(itemId)).toEqual(["dismissed", { answer: "different" }]);
		expect(await runDuplicateScan(ctx)).toMatchObject({ opened: 0 });
		expect(await open()).toEqual([]);
		expect((await getPerson(ctx.db, first)).id).toBe(first);
		expect((await getPerson(ctx.db, second)).id).toBe(second);
	});

	it("sends a question about a card back to the card", async () => {
		const wang = await add(person({ local: "王大明" }));
		const cardId = await newCard();
		const itemId = await openReviewItem(ctx.db, at(), {
			kind: "duplicate_person",
			subjectKey: reviewSubject.duplicateCard(cardId),
			cardId,
			payload: {
				scope: "card",
				candidates: [{ personId: wang, reasons: ["name"], faceSimilarity: null, score: 0.6 }],
			},
		});
		if (itemId === null) throw new Error("question not opened");
		await expect(
			answerReviewItem(ctx, itemId, { action: "merge", keepPersonId: wang }, "owner"),
		).rejects.toMatchObject({ code: "bad_request", details: { cardId } });

		// The list carries what is needed to draw the question: the person and the card's picture.
		const list = await listReviewWithContext(ctx.db, reviewQuerySchema.parse({}));
		expect(list.people[wang]?.name.local).toBe("王大明");
		expect(list.cardThumbs[cardId]).toMatch(/^[0-9a-f]{64}$/);
		expect(list.counts.duplicate_person).toBe(1);

		// Leaving it alone is always possible.
		const dismissed = await answerReviewItem(ctx, itemId, { action: "dismiss" }, "owner");
		expect(dismissed.item.status).toBe("dismissed");
		expect(await status(itemId)).toEqual(["dismissed", { by: "owner" }]);
	});

	it("assigns a face to the chosen person, or rules the offered people out", async () => {
		const wang = await add(person({ local: "王大明" }));
		const lin = await add(person({ local: "林小美" }));
		await insertFace(ctx, embedding({ 0: 1 }), { personId: wang });
		const mine = await insertFace(ctx, embedding({ 0: 0.9, 1: 0.2 }));
		const stranger = await insertFace(ctx, embedding({ 0: 0.8, 2: 0.3 }));
		for (const faceId of [mine, stranger]) {
			await ctx.db.transaction().execute((tx) => suggestForFace(tx, at(), faceId));
		}
		const list = await listReviewWithContext(
			ctx.db,
			reviewQuerySchema.parse({ kind: "face_match" }),
		);
		expect(list.items).toHaveLength(2);
		expect(Object.keys(list.faceCrops).sort()).toEqual([mine, stranger].sort());
		expect(list.people[wang]?.id).toBe(wang);
		const itemFor = (faceId: string) => {
			const item = list.items.find((entry) => entry.payload.faceId === faceId);
			if (item === undefined) throw new Error("no question for the face");
			return item.id;
		};

		await expect(
			answerReviewItem(ctx, itemFor(mine), { action: "checked" }, "owner"),
		).rejects.toMatchObject({ code: "bad_request" });
		// The owner may name someone who was not among the candidates.
		const assigned = await answerReviewItem(
			ctx,
			itemFor(mine),
			{ action: "assign_face", personId: lin },
			"owner",
		);
		expect(assigned).toMatchObject({ personId: lin, item: { status: "resolved" } });
		expect((await getPerson(ctx.db, lin)).faces.map((face) => face.id)).toEqual([mine]);
		// The other face resembles the one just confirmed, so its open question now offers Lin too.
		const refreshed = await getReviewRow(ctx.db, itemFor(stranger));
		expect(
			(JSON.parse(refreshed.payload_json).candidates as Array<{ personId: string }>).map(
				(candidate) => candidate.personId,
			),
		).toEqual([wang, lin]);

		const rejected = await answerReviewItem(
			ctx,
			itemFor(stranger),
			{ action: "reject_face" },
			"owner",
		);
		expect(rejected).toMatchObject({ personId: null, item: { status: "dismissed" } });
		expect(
			await ctx.db
				.selectFrom("face_rejection")
				.select(["face_id", "person_id"])
				.where("face_id", "=", stranger)
				.orderBy("person_id")
				.execute(),
		).toEqual([wang, lin].sort().map((personId) => ({ face_id: stranger, person_id: personId })));
		await expect(
			answerReviewItem(ctx, itemFor(stranger), { action: "reject_face" }, "owner"),
		).rejects.toMatchObject({ code: "conflict" });
	});

	it("adds only the suggested tags the owner accepts", async () => {
		const wang = await add(person({ local: "王大明" }));
		const itemId = await openReviewItem(ctx.db, at(), {
			kind: "tag_suggestion",
			subjectKey: reviewSubject.tagSuggestion(wang),
			personId: wang,
			payload: {
				tags: [
					{ name: "半導體", category: "industry" },
					{ name: "新竹", category: "region" },
				],
			},
		});
		if (itemId === null) throw new Error("question not opened");
		await expect(
			answerReviewItem(
				ctx,
				itemId,
				{ action: "accept_tags", tags: [{ name: "金融", category: "industry" }] },
				"owner",
			),
		).rejects.toMatchObject({ code: "bad_request" });
		await expect(
			answerReviewItem(ctx, itemId, { action: "checked" }, "owner"),
		).rejects.toMatchObject({ code: "bad_request" });

		const result = await answerReviewItem(
			ctx,
			itemId,
			{ action: "accept_tags", tags: [{ name: "半導體", category: "industry" }] },
			"owner",
		);
		expect(result).toMatchObject({ personId: wang, item: { status: "resolved" } });
		expect((await getPerson(ctx.db, wang)).tags).toEqual([
			expect.objectContaining({ name: "半導體", category: "industry", source: "ai" }),
		]);
		expect(await status(itemId)).toEqual(["resolved", { accepted: ["半導體"] }]);
	});

	it("marks uncertain fields as checked, and answers which card is the newer one", async () => {
		const cardId = await newCard();
		const uncertain = await openReviewItem(ctx.db, at(), {
			kind: "field_uncertain",
			subjectKey: reviewSubject.fieldUncertain(cardId),
			cardId,
			payload: { fields: [{ path: "person.name.local", reason: "blurred", value: "王大明" }] },
		});
		if (uncertain === null) throw new Error("question not opened");
		await expect(
			answerReviewItem(ctx, uncertain, { action: "different" }, "owner"),
		).rejects.toMatchObject({ code: "bad_request" });
		const checked = await answerReviewItem(ctx, uncertain, { action: "checked" }, "owner");
		expect(checked.item.status).toBe("resolved");

		const first = await confirmCard(ctx, cardId, request(wangFirstCard()), "owner");
		const secondCard = await newCard();
		clock += 60_000;
		await confirmCard(
			ctx,
			secondCard,
			request(
				draft({ local: "王大明" }, [
					draftIdentity({ local: "範例科技" }, [{ local: "榮譽董事長" }], {
						identityId: first.identityIds[0] ?? null,
					}),
				]),
				{ personId: first.personId },
			),
			"owner",
		);
		const [question] = await open("title_history");
		if (question === undefined) throw new Error("no title question");
		clock += 60_000;
		await expect(
			answerReviewItem(ctx, question.id, { action: "checked" }, "owner"),
		).rejects.toMatchObject({ code: "bad_request" });
		const answered = await answerReviewItem(
			ctx,
			question.id,
			{ action: "title_history", decision: "card_is_newer" },
			"owner",
		);
		expect(answered).toMatchObject({ personId: first.personId, item: { status: "resolved" } });
		const company = (await getPerson(ctx.db, first.personId)).identities[0];
		expect(company?.titles.map((title) => [title.title.local, title.isCurrent])).toEqual([
			["董事長", false],
			["執行長", false],
			["榮譽董事長", true],
		]);
		await expect(
			answerReviewItem(ctx, "missing", { action: "dismiss" }, "owner"),
		).rejects.toMatchObject({ code: "not_found" });
	});
});
