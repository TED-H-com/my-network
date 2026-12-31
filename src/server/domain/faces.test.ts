import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	embedding,
	frontCrop,
	insertFace,
	insertPhoto,
	photoBytes,
	ScriptedFaceEngine,
	TEST_FACE_MODEL,
} from "../../../test/helpers/faces.ts";
import { renderTestCard } from "../../../test/helpers/images.ts";
import { person } from "../../../test/helpers/people.ts";
import { createTestRuntime, type TestRuntime } from "../../../test/helpers/runtime.ts";
import { AnyOrder } from "../../../test/helpers/staging.ts";
import { peopleQuerySchema } from "../../shared/api.ts";
import { createRuntime } from "../bootstrap.ts";
import type { AppContext } from "../context.ts";
import { createFaceProvision } from "../face/provision.ts";
import { createCard, refreshDraftCandidates } from "./cards.ts";
import { confirmedFaceCounts } from "./face-status.ts";
import {
	addPersonPhoto,
	assignFace,
	bytesToEmbedding,
	cosineSimilarity,
	deletePersonPhoto,
	detectCardImageFaces,
	embeddingToBytes,
	faceMatchesForFaces,
	findByFace,
	getCardFaces,
	getPersonPhoto,
	matchEmbedding,
	matchFace,
	rejectFace,
	removeUnmatchedFace,
	scanPersonPhoto,
	setAvatar,
	storePersonPhoto,
	suggestForFace,
	unassignFace,
} from "./faces.ts";
import { archivePerson } from "./lifecycle.ts";
import { mergePeople } from "./merge.ts";
import { getPerson, listPeople, savePerson } from "./people.ts";
import { listReviewItems, reviewQuerySchema } from "./review.ts";
import { writeSetting } from "./settings.ts";

/** Two unit vectors built this way have a cosine similarity of exactly `similarity`. */
const towards = (axis: number, similarity: number, other: number) =>
	embedding({ [axis]: similarity, [other]: Math.sqrt(1 - similarity * similarity) });

describe("faces", () => {
	let runtime: TestRuntime;
	let ctx: AppContext;
	let engine: ScriptedFaceEngine;
	let clock: number;

	beforeEach(async () => {
		clock = Date.parse("2026-12-26T09:00:00.000Z");
		engine = new ScriptedFaceEngine();
		runtime = await createTestRuntime({}, { now: () => new Date(clock), faces: engine });
		ctx = runtime.ctx;
	});
	afterEach(async () => {
		await runtime.dispose();
	});

	const add = async (name: string) =>
		(await savePerson(ctx, null, { edit: person({ local: name }), baseUpdatedAt: null }, "owner"))
			.id;
	const at = () => new Date(clock).toISOString();
	const inTx = <T>(run: Parameters<ReturnType<AppContext["db"]["transaction"]>["execute"]>[0]) =>
		ctx.db.transaction().execute(run) as Promise<T>;
	const questions = async (status: "open" | "resolved" | "dismissed" = "open") =>
		(await listReviewItems(ctx.db, reviewQuerySchema.parse({ status, kind: "face_match" }))).items;
	const options = { model: TEST_FACE_MODEL, threshold: 0.363 };

	it("skips damaged vectors and keeps the strongest match across tied portraits", async () => {
		const first = await add("林玉");
		const second = await add("王怡");
		const vector = embedding({ 0: 1 });
		await insertFace(ctx, vector, { personId: second });
		const early = await insertFace(ctx, vector, { personId: first });
		const late = await insertFace(ctx, vector, { personId: first });
		const broken = await insertFace(ctx, vector, { personId: await add("陳宇") });
		await ctx.db
			.updateTable("face")
			.set({ embedding: Buffer.alloc(4) })
			.where("id", "=", broken)
			.execute();
		await ctx.db
			.updateTable("face")
			.set({ landmarks_json: "[{}]" })
			.where("id", "=", early)
			.execute();
		const db = ctx.db.withPlugin(new AnyOrder());
		for (let i = 0; i < 8; i++) {
			expect((await getPerson(db, first)).faces).toMatchObject([
				{ id: early, landmarks: [] },
				{ id: late },
			]);
			expect((await matchEmbedding(db, vector, options)).map((c) => c.personId)).toEqual([
				first,
				second,
			]);
		}
		const weak = await insertFace(ctx, towards(0, 0.7, 1));
		expect(await faceMatchesForFaces(ctx.db, [early, weak])).toEqual(
			new Map([
				[first, 1],
				[second, 1],
			]),
		);
	});

	it("skips damaged lookalikes and never guesses from a truncated confirmation", async () => {
		const personId = await add("王怡");
		const vector = embedding({ 0: 1 });
		const probe = await insertFace(ctx, vector);
		const damaged = await insertFace(ctx, vector);
		const valid = await insertFace(ctx, vector);
		await ctx.db
			.updateTable("face")
			.set({ embedding: Buffer.alloc(4) })
			.where("id", "in", [probe, damaged])
			.execute();
		await inTx((tx) => assignFace(tx, at(), probe, personId, { actor: "owner" }));
		expect(await questions()).toEqual([]);
		await inTx((tx) => assignFace(tx, at(), valid, personId, { actor: "owner" }));
		expect(await questions()).toEqual([]);
		expect((await getPerson(ctx.db, personId)).faces).toHaveLength(2);
	});

	it("ignores a lookalike without a source picture during backfill", async () => {
		const personId = await add("林玉");
		const vector = embedding({ 0: 1 });
		const photoId = await insertPhoto(ctx, { personId, facesModel: "old" });
		const confirmed = await insertFace(ctx, vector, { personId, photoId, model: "old" });
		// Both source columns are nullable in a restored database.
		const orphan = await insertFace(ctx, vector);
		await ctx.db
			.updateTable("face")
			.set({ person_photo_id: null })
			.where("id", "=", orphan)
			.execute();
		engine.next({ vector });
		expect((await scanPersonPhoto(ctx, photoId, "job")).faceIds).toEqual([confirmed]);
		expect(await questions()).toEqual([]);
		expect((await getPerson(ctx.db, personId)).faces).toMatchObject([{ id: confirmed }]);
	});

	it("refuses missing inputs and a photo for a merged person", async () => {
		const id = await add("林玉");
		await mergePeople(ctx, await add("林鈺"), id, "owner");
		const bytes = await photoBytes();
		await expect(
			storePersonPhoto(ctx, { personId: id, cardId: null, bytes }),
		).rejects.toMatchObject({ code: "conflict" });
		await expect(
			storePersonPhoto(ctx, { personId: null, cardId: "gone", bytes }),
		).rejects.toMatchObject({ code: "not_found" });
		await expect(setAvatar(ctx, "gone", null, "owner")).rejects.toMatchObject({
			code: "not_found",
		});
		await expect(matchFace(ctx.db, "gone")).rejects.toMatchObject({ code: "not_found" });
		expect(await ctx.db.selectFrom("person_photo").select("id").execute()).toEqual([]);
	});

	it("deletes an unfiled photo and refuses a late scan", async () => {
		const id = await insertPhoto(ctx);
		const face = await insertFace(ctx, embedding({ 0: 1 }), { photoId: id });
		await deletePersonPhoto(ctx, id, "owner");
		await expect(scanPersonPhoto(ctx, id, "job")).rejects.toMatchObject({ code: "not_found" });
		await expect(matchFace(ctx.db, face)).rejects.toMatchObject({ code: "not_found" });
	});

	it("refreshes a solo portrait on a draft without suggesting its confirmed owner", async () => {
		const personId = await add("林玉");
		const card = await createCard(ctx, { front: await renderTestCard() });
		const photoId = await insertPhoto(ctx, { personId, cardId: card.id, facesModel: "" });
		const publish = vi.spyOn(ctx.events, "publish");
		engine.next({ vector: embedding({ 0: 1 }) });
		const scan = await scanPersonPhoto(ctx, photoId, "job", refreshDraftCandidates);
		expect(scan.suggestions).toEqual([]);
		expect((await getPerson(ctx.db, personId)).faces).toMatchObject([{ id: scan.faceIds[0] }]);
		expect(publish).toHaveBeenCalledWith({ type: "person", personId });
	});

	it("preserves a claim with an unreadable box until removal and updates the card", async () => {
		const personId = await add("林玉");
		const card = await createCard(ctx, { front: await renderTestCard() });
		const photoId = await insertPhoto(ctx, { personId, cardId: card.id, facesModel: "old" });
		const vector = embedding({ 0: 1 });
		const id = await insertFace(ctx, vector, { personId, photoId, model: "old" });
		await ctx.db.updateTable("face").set({ box_json: "{}" }).where("id", "=", id).execute();
		engine.next({ vector });
		await scanPersonPhoto(ctx, photoId, "job");
		expect(await confirmedFaceCounts(ctx.db, engine.model)).toMatchObject({ unmatched: 1 });
		await expect(removeUnmatchedFace({ ...ctx, faces: null }, id, "owner")).rejects.toMatchObject({
			code: "not_configured",
		});
		const publish = vi.spyOn(ctx.events, "publish");
		expect(await removeUnmatchedFace(ctx, id, "owner")).toBe(card.id);
		expect(publish).toHaveBeenCalledWith({ type: "card", cardId: card.id });
		expect((await getPerson(ctx.db, personId)).faces).toEqual([]);
	});

	it("reports an unavailable engine when search arrives during shutdown", async () => {
		const models = createFaceProvision({
			modelDir: runtime.dataDir,
			mode: "manual",
			log: ctx.log,
			files: [],
			createEngine: async () => engine,
		});
		await models.load();
		await models.close();
		await expect(
			findByFace({ ...ctx, faceModels: models, faces: models.engine }, await photoBytes()),
		).rejects.toMatchObject({ code: "not_configured", details: { faceModels: "ready" } });
	});

	it("stores an embedding as bytes and reads the same numbers back", () => {
		const vector = towards(3, 0.8, 40);
		const bytes = embeddingToBytes(vector);
		expect(bytes.byteLength).toBe(512);
		expect([...bytesToEmbedding(bytes)]).toEqual([...vector]);
		expect(cosineSimilarity(vector, embedding({ 3: 1 }))).toBeCloseTo(0.8, 6);
		expect(cosineSimilarity(vector, new Float32Array(128))).toBe(0);
		expect(() => embeddingToBytes(new Float32Array(4))).toThrow(/128/);
		expect(() => bytesToEmbedding(new Uint8Array(8))).toThrow(/wrong length/);
	});

	it("offers the people a face resembles: best first, once per person, above the threshold only", async () => {
		const wang = await add("王大明");
		const lin = await add("林小美");
		const chen = await add("陳志明");
		await insertFace(ctx, towards(0, 0.5, 9), { personId: wang });
		const wangBest = await insertFace(ctx, towards(0, 0.9, 10), { personId: wang });
		const linFace = await insertFace(ctx, embedding({ 1: 1 }), { personId: lin });
		await insertFace(ctx, embedding({ 2: 1 }), { personId: chen });
		// A face nobody is confirmed as, and one from another model, are never offered.
		await insertFace(ctx, embedding({ 0: 1 }));
		await insertFace(ctx, embedding({ 0: 1 }), { personId: chen, model: "another-model" });

		const probe = embedding({ 0: 0.8, 1: 0.6 });
		const found = await matchEmbedding(ctx.db, probe, options);
		expect(found.map((candidate) => candidate.personId)).toEqual([wang, lin]);
		expect(found[0]?.faceId).toBe(wangBest);
		expect(found[0]?.similarity).toBeCloseTo(0.72, 5);
		expect(found[1]).toMatchObject({ personId: lin, faceId: linFace });
		expect(found[1]?.similarity).toBeCloseTo(0.6, 5);

		expect(await matchEmbedding(ctx.db, probe, { ...options, threshold: 0.7 })).toHaveLength(1);
		expect(await matchEmbedding(ctx.db, probe, { ...options, limit: 1 })).toHaveLength(1);
		expect(
			await matchEmbedding(ctx.db, probe, { ...options, excludePersonIds: new Set([wang]) }),
		).toHaveLength(1);

		// Archived people are not offered; a merged record's faces answer as the surviving person.
		await archivePerson(ctx, lin, "owner");
		expect((await matchEmbedding(ctx.db, probe, options)).map((c) => c.personId)).toEqual([wang]);
		const kept = await add("王大明（另一筆）");
		await mergePeople(ctx, kept, wang, "owner");
		expect((await matchEmbedding(ctx.db, probe, options)).map((c) => c.personId)).toEqual([kept]);
	});

	it("asks about a strong resemblance only; a mild one is listed for whoever is looking", async () => {
		const wang = await add("王大明");
		const lin = await add("林小美");
		await insertFace(ctx, embedding({ 0: 1 }), { personId: wang });
		await insertFace(ctx, embedding({ 1: 1 }), { personId: lin });
		const asked = async () =>
			(await questions()).map((item) => (item.payload as { faceId: string }).faceId).sort();
		const suggest = (faceId: string) =>
			inTx<Awaited<ReturnType<typeof suggestForFace>>>((tx) => suggestForFace(tx, at(), faceId));

		// 0.42 is what two strangers reach now and then. Listed, not asked about.
		const mild = await insertFace(ctx, towards(0, 0.42, 50));
		const offered = await suggest(mild);
		expect(offered.map((candidate) => candidate.personId)).toEqual([wang]);
		expect(offered[0]?.similarity).toBeCloseTo(0.42, 5);
		expect(await questions()).toEqual([]);
		expect((await matchFace(ctx.db, mild)).map((candidate) => candidate.personId)).toEqual([wang]);
		expect((await faceMatchesForFaces(ctx.db, [mild])).get(wang)).toBeCloseTo(0.42, 5);

		// Much like Lin and a little like Wang: both are returned, the question names Lin alone.
		const both = await insertFace(
			ctx,
			embedding({ 0: 0.45, 1: 0.8, 51: Math.sqrt(1 - 0.45 ** 2 - 0.8 ** 2) }),
		);
		expect((await suggest(both)).map((candidate) => candidate.personId)).toEqual([lin, wang]);
		const [question] = await questions();
		expect(question?.payload).toEqual({
			faceId: both,
			candidates: [{ personId: lin, similarity: expect.closeTo(0.8, 5) }],
		});

		// A newly confirmed face is held against the unclaimed ones by the same rule.
		const twin = await insertFace(ctx, towards(2, 0.9, 60));
		await insertFace(ctx, towards(2, 0.45, 61));
		const chen = await add("陳志明");
		const chenFace = await insertFace(ctx, embedding({ 2: 1 }));
		await inTx((tx) => assignFace(tx, at(), chenFace, chen, { actor: "owner" }));
		expect(await asked()).toEqual([both, twin].sort());

		// The line is the owner's to move.
		await writeSetting(ctx.db, at(), "face", { suggestThreshold: 0.363, strongThreshold: 0.4 });
		await suggest(mild);
		expect(await asked()).toEqual([both, twin, mild].sort());
	});

	it("asks whose face it is, and never offers again someone the owner ruled out", async () => {
		const wang = await add("王大明");
		const lin = await add("林小美");
		await insertFace(ctx, embedding({ 0: 1 }), { personId: wang });
		await insertFace(ctx, embedding({ 1: 1 }), { personId: lin });
		const unknown = await insertFace(ctx, embedding({ 0: 0.8, 1: 0.6 }));

		const offered = await inTx<Awaited<ReturnType<typeof suggestForFace>>>((tx) =>
			suggestForFace(tx, at(), unknown),
		);
		expect(offered.map((candidate) => candidate.personId)).toEqual([wang, lin]);
		const [question] = await questions();
		expect(question?.payload).toMatchObject({
			faceId: unknown,
			candidates: [{ personId: wang }, { personId: lin }],
		});

		await inTx((tx) => rejectFace(tx, at(), unknown, [wang]));
		expect(await questions()).toMatchObject([
			{ payload: { faceId: unknown, candidates: [{ personId: lin }] } },
		]);
		expect((await matchFace(ctx.db, unknown)).map((candidate) => candidate.personId)).toEqual([
			lin,
		]);
		expect([...(await faceMatchesForFaces(ctx.db, [unknown])).keys()]).toEqual([lin]);
		await inTx((tx) => rejectFace(tx, at(), unknown, [lin]));
		expect(await questions()).toHaveLength(0);
		expect(await questions("dismissed")).toHaveLength(1);
		// The answered question stays answered.
		await inTx((tx) => suggestForFace(tx, at(), unknown));
		expect(await questions()).toHaveLength(0);
		expect(await questions("dismissed")).toHaveLength(1);

		// A face that resembles nobody asks nothing.
		const stranger = await insertFace(ctx, embedding({ 50: 1 }));
		expect(await inTx((tx) => suggestForFace(tx, at(), stranger))).toEqual([]);
		expect(await questions()).toHaveLength(0);
	});

	it("lets the contact list show only people with, or without, a confirmed face", async () => {
		const wang = await add("王大明");
		await add("林小美");
		await insertFace(ctx, embedding({ 0: 1 }), { personId: wang });
		await insertFace(ctx, embedding({ 1: 1 }));
		const names = async (face: "with" | "without") =>
			(await listPeople(ctx, peopleQuerySchema.parse({ face }))).items.map(
				(item) => item.name.local,
			);
		expect(await names("with")).toEqual(["王大明"]);
		expect(await names("without")).toEqual(["林小美"]);
	});

	it("gives the best similarity per person across several faces of one card", async () => {
		const wang = await add("王大明");
		await insertFace(ctx, embedding({ 0: 1 }), { personId: wang });
		const weak = await insertFace(ctx, towards(0, 0.4, 20));
		const strong = await insertFace(ctx, towards(0, 0.9, 21));
		const none = await insertFace(ctx, embedding({ 60: 1 }));
		const best = await faceMatchesForFaces(ctx.db, [weak, strong, none]);
		expect(best.size).toBe(1);
		expect(best.get(wang)).toBeCloseTo(0.9, 5);
	});

	it("confirms a face as a person, files its photo under them, and can take it back", async () => {
		const wang = await add("王大明");
		const lin = await add("林小美");
		await insertFace(ctx, embedding({ 0: 1 }), { personId: wang });
		const photoId = await insertPhoto(ctx);
		const face = await insertFace(ctx, towards(0, 0.9, 30), { photoId });
		await inTx((tx) => suggestForFace(tx, at(), face));
		await inTx((tx) => rejectFace(tx, at(), face, [lin]));
		// Ruling out someone else leaves Wang as a candidate.
		expect(await questions()).toMatchObject([
			{ payload: { faceId: face, candidates: [{ personId: wang }] } },
		]);

		clock += 60_000;
		await inTx((tx) => assignFace(tx, at(), face, wang, { actor: "owner" }));
		const detail = await getPerson(ctx.db, wang);
		expect(detail.photos.map((photo) => photo.id)).toContain(photoId);
		expect(detail.faces.map((item) => item.id)).toContain(face);
		expect(detail.updatedAt).toBe(at());
		const log = await ctx.db
			.selectFrom("change_log")
			.select(["action", "before_json", "after_json"])
			.where("entity_type", "=", "face")
			.where("entity_id", "=", face)
			.execute();
		expect(log).toEqual([
			{
				action: "assign",
				before_json: JSON.stringify({ personId: null }),
				after_json: JSON.stringify({ personId: wang }),
			},
		]);
		// Assigning again is not a change.
		await inTx((tx) => assignFace(tx, at(), face, wang, { actor: "owner" }));
		expect(
			await ctx.db.selectFrom("change_log").select("id").where("entity_id", "=", face).execute(),
		).toHaveLength(1);

		// Saying "it is Lin after all" forgets that Lin was ruled out.
		await inTx((tx) => assignFace(tx, at(), face, lin, { actor: "owner" }));
		expect(
			await ctx.db.selectFrom("face_rejection").selectAll().where("face_id", "=", face).execute(),
		).toEqual([]);

		await setAvatar(ctx, lin, face, "owner");
		expect((await getPerson(ctx.db, lin)).avatarFaceId).toBe(face);
		await expect(setAvatar(ctx, wang, face, "owner")).rejects.toMatchObject({
			code: "bad_request",
		});
		await inTx((tx) => unassignFace(tx, at(), face, { actor: "owner" }));
		const after = await getPerson(ctx.db, lin);
		expect(after.avatarFaceId).toBeNull();
		expect(after.faces.map((item) => item.id)).not.toContain(face);
		// The photo and the face are still stored.
		expect(
			await ctx.db.selectFrom("face").select("person_id").where("id", "=", face).execute(),
		).toEqual([{ person_id: null }]);

		await expect(
			inTx((tx) => assignFace(tx, at(), face, "nobody", { actor: "owner" })),
		).rejects.toMatchObject({ code: "not_found" });
		await expect(
			inTx((tx) => assignFace(tx, at(), "no-face", wang, { actor: "owner" })),
		).rejects.toMatchObject({ code: "not_found" });
	});

	it("closes the question when the owner says who it is", async () => {
		const wang = await add("王大明");
		await insertFace(ctx, embedding({ 0: 1 }), { personId: wang });
		const face = await insertFace(ctx, towards(0, 0.9, 30));
		await inTx((tx) => suggestForFace(tx, at(), face));
		expect(await questions()).toHaveLength(1);
		await inTx((tx) => assignFace(tx, at(), face, wang, { actor: "owner" }));
		expect(await questions()).toHaveLength(0);
		expect(await questions("resolved")).toHaveLength(1);
	});

	it("asks about look-alikes of a newly confirmed face, also where the owner had said “none of these”", async () => {
		const wang = await add("王大明");
		const lin = await add("林小美");
		await insertFace(ctx, embedding({ 0: 1 }), { personId: wang });
		// Two photos of someone not stored yet, taken with two different cards.
		const firstCard = await createCard(ctx, { front: await renderTestCard() });
		const secondCard = await createCard(ctx, {
			front: await renderTestCard({ lines: ["林小美"] }),
		});
		const firstFace = await insertFace(ctx, towards(7, 0.95, 80), {
			photoId: await insertPhoto(ctx, { cardId: firstCard.id }),
		});
		const secondFace = await insertFace(ctx, towards(7, 0.9, 81), {
			photoId: await insertPhoto(ctx, { cardId: secondCard.id }),
		});
		// A third face looks a little like Wang; the owner said it is not him.
		const third = await insertFace(ctx, embedding({ 0: 0.5, 7: 0.8 }));
		await inTx((tx) => suggestForFace(tx, at(), third));
		await inTx((tx) => rejectFace(tx, at(), third, [wang]));
		expect(await questions()).toHaveLength(0);

		// The owner confirms the first card's photo as Lin: the other two faces now have someone to
		// be, and each is asked about once, on the card it was captured with.
		await inTx((tx) => assignFace(tx, at(), firstFace, lin, { actor: "owner" }));
		const asked = await questions();
		expect(asked.map((item) => item.payload.faceId).sort()).toEqual([secondFace, third].sort());
		const second = asked.find((item) => item.payload.faceId === secondFace);
		expect(second?.cardId).toBe(secondCard.id);
		expect(second?.payload.candidates).toMatchObject([{ personId: lin }]);
		// Wang stays ruled out for the third face.
		expect(asked.find((item) => item.payload.faceId === third)?.payload.candidates).toMatchObject([
			{ personId: lin },
		]);

		// "None of these" for Lin as well: confirming more of Lin's faces does not ask again.
		await inTx((tx) => rejectFace(tx, at(), third, [lin]));
		await inTx((tx) => assignFace(tx, at(), secondFace, lin, { actor: "owner" }));
		expect(await questions()).toHaveLength(0);
	});

	it("takes a photo of one person as that person's face, because the owner chose it", async () => {
		const wang = await add("王大明");
		engine.next({ vector: embedding({ 0: 1 }) });
		const first = await addPersonPhoto(
			ctx,
			{ bytes: await photoBytes(10), personId: wang, cardId: null },
			"owner",
		);
		expect(first.photo.personId).toBe(wang);
		expect(first.photo.faces).toHaveLength(1);
		expect(first.photo.faces[0]?.personId).toBe(wang);
		expect(first.suggestions).toEqual([]);
		expect(first.photo.width).toBe(96);

		// A later photo of an unknown person, taken with a card: the look-alike is offered, not assumed.
		const card = await createCard(ctx, { front: await renderTestCard() });
		engine.next({ vector: towards(0, 0.9, 5) });
		const second = await addPersonPhoto(
			ctx,
			{ bytes: await photoBytes(20), personId: null, cardId: card.id },
			"owner",
		);
		expect(second.photo.faces[0]?.personId).toBeNull();
		expect(second.suggestions).toHaveLength(1);
		expect(second.suggestions[0]?.candidates[0]?.personId).toBe(wang);
		// While the card is a draft, whose face this is belongs to the card's own question:
		// nothing is asked about the face by itself.
		expect(await questions()).toEqual([]);
		const captured = await getCardFaces(ctx.db, card.id);
		expect(captured.photos.map((photo) => photo.id)).toEqual([second.photo.id]);
		expect(captured.printed).toEqual([]);

		// A photo that came with no card is asked about by itself.
		engine.next({ vector: towards(0, 0.8, 6) });
		const third = await addPersonPhoto(
			ctx,
			{ bytes: await photoBytes(30), personId: null, cardId: null },
			"owner",
		);
		expect(third.suggestions[0]?.candidates[0]?.personId).toBe(wang);
		const asked = await questions();
		expect(asked.map((item) => item.payload.faceId)).toEqual([third.photo.faces[0]?.id]);
		expect(asked[0]?.cardId).toBeNull();
	});

	it("claims nothing when a photo of a person shows several faces", async () => {
		const wang = await add("王大明");
		engine.next({ vector: embedding({ 0: 1 }) }, { vector: embedding({ 1: 1 }) });
		const group = await addPersonPhoto(
			ctx,
			{ bytes: await photoBytes(30), personId: wang, cardId: null },
			"owner",
		);
		expect(group.photo.personId).toBe(wang);
		expect(group.photo.faces.map((face) => face.personId)).toEqual([null, null]);
		expect((await getPerson(ctx.db, wang)).faces).toEqual([]);

		await expect(
			addPersonPhoto(
				ctx,
				{ bytes: await photoBytes(31), personId: "nobody", cardId: null },
				"owner",
			),
		).rejects.toMatchObject({ code: "not_found" });
		await expect(
			addPersonPhoto(
				ctx,
				{ bytes: Buffer.from("not an image"), personId: wang, cardId: null },
				"owner",
			),
		).rejects.toMatchObject({ code: "unsupported_media" });
	});

	it("keeps photos without face recognition when the models are not installed", async () => {
		const bare = await createTestRuntime();
		try {
			const id = (
				await savePerson(
					bare.ctx,
					null,
					{ edit: person({ local: "王大明" }), baseUpdatedAt: null },
					"owner",
				)
			).id;
			const stored = await addPersonPhoto(
				bare.ctx,
				{ bytes: await photoBytes(40), personId: id, cardId: null },
				"owner",
			);
			expect(stored.photo.faces).toEqual([]);
			expect((await getPerson(bare.ctx.db, id)).photos).toHaveLength(1);
			await expect(findByFace(bare.ctx, await photoBytes(41))).rejects.toMatchObject({
				code: "not_configured",
				message: expect.stringContaining("mynetwork models fetch"),
				details: { faceModels: "missing" },
			});
			const card = await createCard(bare.ctx, { front: await photoBytes(42) });
			expect(await detectCardImageFaces(bare.ctx, await frontCrop(bare.ctx, card.id))).toEqual([]);
		} finally {
			await bare.dispose();
		}
	});

	it("re-embeds a confirmed face once, preserving decisions and restoring find-by-face", async () => {
		const personId = await add("王大明");
		const other = await add("林小美");
		const bytes = await photoBytes();
		engine.next({ vector: embedding({ 0: 1 }) });
		const { photo } = await addPersonPhoto(ctx, { bytes, personId, cardId: null }, "owner");
		const row = () =>
			ctx.db
				.selectFrom("face")
				.selectAll()
				.where("person_photo_id", "=", photo.id)
				.executeTakeFirstOrThrow();
		const old = await row();
		await inTx((tx) => rejectFace(tx, at(), old.id, [other]));
		const rejected = () =>
			ctx.db.selectFrom("face_rejection").selectAll().where("face_id", "=", old.id).execute();
		const before = await rejected();
		expect(before).toHaveLength(1);
		clock += 60_000;
		engine.model = "v2";
		const vector = embedding({ 1: 1 });
		engine.next({ vector });
		expect((await findByFace(ctx, bytes)).faces[0]?.candidates).toEqual([]);
		const events: unknown[] = [];
		const stop = ctx.events.subscribe((event) => events.push(event));
		engine.next({ vector, x: 7, score: 0.95 });
		expect((await scanPersonPhoto(ctx, photo.id, "job")).faceIds).toEqual([old.id]);
		const updated = await row();
		expect(updated).toMatchObject({
			id: old.id,
			person_id: personId,
			assigned_at: old.assigned_at,
			created_at: old.created_at,
			model: engine.model,
		});
		expect(updated.score).toBeCloseTo(0.95);
		expect(JSON.parse(updated.box_json).x).toBe(7);
		expect(updated.landmarks_json).not.toBe(old.landmarks_json);
		expect(updated.crop_sha).not.toBe(old.crop_sha);
		expect(bytesToEmbedding(updated.embedding)).toEqual(vector);
		expect(await rejected()).toEqual(before);
		expect(events).toContainEqual({ type: "person", personId });
		events.length = 0;
		engine.next({ vector });
		expect(await scanPersonPhoto(ctx, photo.id, "job")).toEqual({ faceIds: [], suggestions: [] });
		expect(await row()).toEqual(updated);
		expect(events).toEqual([]);
		stop();
		expect((await findByFace(ctx, bytes)).faces[0]?.candidates).toMatchObject([
			{ personId, faceId: old.id, similarity: 1 },
		]);
		expect(
			await ctx.db
				.selectFrom("change_log")
				.select("actor")
				.where("action", "=", "reembed")
				.where("entity_id", "=", old.id)
				.execute(),
		).toEqual([{ actor: "job" }]);
	});

	it("matches the best boxes one-to-one, retains unclaimed faces and adds new detections", async () => {
		const personId = await add("王大明");
		const vector = embedding({ 0: 1 });
		engine.next({ vector, x: 4 }, { vector, x: 15 });
		const { photo } = await addPersonPhoto(
			ctx,
			{ bytes: await photoBytes(), personId, cardId: null },
			"owner",
		);
		const [first, second] = photo.faces;
		if (!first || !second) throw new Error("Expected two faces");
		await inTx((tx) => assignFace(tx, at(), first.id, personId, { actor: "owner" }));
		engine.model = "v2";
		// The first detection overlaps both boxes, but belongs to the unclaimed one.
		engine.next({ vector, x: 14 }, { vector, x: 5 }, { vector: embedding({ 1: 1 }), x: 54 });
		const scan = await scanPersonPhoto(ctx, photo.id, "job");
		expect(scan.faceIds).toHaveLength(3);
		expect(scan.faceIds[1]).toBe(first.id);
		expect(scan.faceIds[0]).toBe(second.id);
		expect(scan.suggestions).toMatchObject([
			{ faceId: scan.faceIds[0], candidates: [{ personId }] },
		]);
		expect((await getPersonPhoto(ctx.db, photo.id)).faces).toMatchObject([
			{ id: first.id, personId, box: { x: 5 } },
			{ id: scan.faceIds[0], personId: null, box: { x: 14 } },
			{ id: scan.faceIds[2], personId: null, box: { x: 54 } },
		]);
		expect(await questions()).toHaveLength(1);
	});

	it("reserves the best overlap for an unclaimed face even when a claim also overlaps", async () => {
		const personId = await add("王大明");
		const vector = embedding({ 0: 1 });
		engine.next({ vector, x: 4 }, { vector, x: 15 });
		const { photo } = await addPersonPhoto(
			ctx,
			{ bytes: await photoBytes(), personId, cardId: null },
			"owner",
		);
		const [first, second] = photo.faces;
		if (!first || !second) throw new Error("Expected two faces");
		await inTx((tx) => assignFace(tx, at(), first.id, personId, { actor: "owner" }));
		engine.model = "v2";
		engine.next({ vector, x: 14 });
		const scan = await scanPersonPhoto(ctx, photo.id, "job");
		expect(scan.faceIds).toHaveLength(1);
		expect(scan.faceIds[0]).toBe(second.id);
		expect((await getPersonPhoto(ctx.db, photo.id)).faces).toMatchObject([
			{ id: first.id, personId, box: { x: 4 } },
			{ id: scan.faceIds[0], personId: null, box: { x: 14 } },
		]);
		expect(await confirmedFaceCounts(ctx.db, engine.model)).toEqual({
			current: 0,
			pending: 0,
			unmatched: 1,
		});
	});

	it("reserves overlaps before matching remaining claims by strongest same-model similarity", async () => {
		const personId = await add("王大明");
		const card = await createCard(ctx, { front: await renderTestCard() });
		const image = await frontCrop(ctx, card.id);
		const vector = embedding({ 0: 1 });
		engine.next(
			{ vector, x: 4 },
			{ vector: embedding({ 1: 1 }), x: 60 },
			{ vector: embedding({ 2: 1 }), x: 115 },
			{ vector: embedding({ 3: 1 }), x: 170 },
		);
		const ids = await detectCardImageFaces(ctx, image);
		const older = ids[3];
		if (!older) throw new Error("Missing fourth face");
		for (const id of ids)
			await inTx((tx) => assignFace(tx, at(), id, personId, { actor: "owner" }));
		await writeSetting(ctx.db, at(), "face", { suggestThreshold: 0.363, strongThreshold: 0.8 });
		await ctx.db
			.updateTable("card_image")
			.set({ faces_model: "" })
			.where("id", "=", image.id)
			.execute();
		await ctx.db.updateTable("face").set({ model: "old" }).where("id", "=", older).execute();
		engine.next(
			{ vector, x: 60 }, // This box belongs to the second claim despite resembling the first.
			{ vector: towards(0, 0.85, 7), x: 230 },
			{ vector: towards(0, 0.95, 7), x: 285 },
			{ vector: towards(2, 0.7, 7), x: 340 },
			{ vector: embedding({ 3: 1 }), x: 395 },
		);
		const found = await detectCardImageFaces(ctx, image);
		expect(found[0]).toBe(ids[1]);
		expect(found[2]).toBe(ids[0]);
		expect(found.filter((id) => ids.includes(id))).toEqual([ids[1], ids[0]]);
	});

	it("restores an open face question when its confirmation is rescanned later", async () => {
		const personId = await add("王大明");
		const vector = embedding({ 0: 1 });
		const known = await insertPhoto(ctx, { personId });
		await insertFace(ctx, vector, { personId, photoId: known });
		engine.next({ vector });
		const { photo } = await addPersonPhoto(
			ctx,
			{ bytes: await photoBytes(), personId: null, cardId: null },
			"owner",
		);
		const [question] = await questions();
		expect(question).toBeDefined();
		engine.model = "v2";
		engine.next({ vector });
		await scanPersonPhoto(ctx, photo.id, "job");
		expect(await questions()).toEqual([]);
		engine.next({ vector });
		await scanPersonPhoto(ctx, known, "job");
		expect(await questions()).toMatchObject([
			{ id: question?.id, payload: { faceId: photo.faces[0]?.id, candidates: [{ personId }] } },
		]);
	});

	it("uploads all face crops before starting the scan transaction", async () => {
		const photoId = await insertPhoto(ctx, { facesModel: "" });
		engine.next({ vector: embedding({ 0: 1 }) }, { vector: embedding({ 1: 1 }) });
		const put = vi.spyOn(ctx.blobs, "put");
		const transaction = vi.spyOn(ctx.db, "transaction");
		try {
			await scanPersonPhoto(ctx, photoId, "job");
			expect(put).toHaveBeenCalledTimes(2);
			expect(transaction).toHaveBeenCalledTimes(1);
			expect(Math.max(...put.mock.invocationCallOrder)).toBeLessThan(
				Math.min(...transaction.mock.invocationCallOrder),
			);
		} finally {
			put.mockRestore();
			transaction.mockRestore();
		}
	});

	it("keeps unclaimed face rejections and refreshes only eligible suggestions across models", async () => {
		const rejected = await add("王大明");
		const eligible = await add("林小美");
		const old = embedding({ 0: 1 });
		const vector = embedding({ 1: 1 });
		for (const personId of [rejected, eligible]) {
			await insertFace(ctx, old, { personId });
			await insertFace(ctx, vector, { personId, model: "v2" });
		}
		engine.next({ vector: old }, { vector: old, x: 54 });
		const { photo } = await addPersonPhoto(
			ctx,
			{ bytes: await photoBytes(), personId: null, cardId: null },
			"owner",
		);
		const [face, stale] = photo.faces;
		if (!face || !stale) throw new Error("Expected two faces");
		await inTx((tx) => rejectFace(tx, at(), face.id, [rejected]));
		const rejections = () =>
			ctx.db.selectFrom("face_rejection").selectAll().where("face_id", "=", face.id).execute();
		const before = await rejections();
		expect(before).toMatchObject([{ person_id: rejected }]);
		const question = (await questions()).find((item) => item.payload.faceId === face.id);
		expect(question).toBeDefined();
		clock += 60_000;
		engine.model = "v2";
		engine.next({ vector, x: 7, score: 0.96 });
		const scan = await scanPersonPhoto(ctx, photo.id, "job");
		expect(scan.faceIds).toEqual([face.id]);
		expect(scan.suggestions).toMatchObject([
			{ faceId: face.id, candidates: [{ personId: eligible }] },
		]);
		expect(await questions()).toMatchObject([
			{ id: question?.id, payload: { faceId: face.id, candidates: [{ personId: eligible }] } },
		]);
		expect(await questions("dismissed")).toMatchObject([{ payload: { faceId: stale.id } }]);
		expect(await rejections()).toEqual(before);
		const updated = (await getPersonPhoto(ctx.db, photo.id)).faces;
		expect(updated).toMatchObject([{ id: face.id, personId: null, box: { x: 7 } }]);
		expect(updated[0]?.cropSha).not.toBe(face.cropSha);
		expect(updated[0]?.landmarks).not.toEqual(face.landmarks);
		expect(updated[0]?.score).toBeCloseTo(0.96);
	});

	it("does not reclaim a solo portrait rejected for its own person on rescan", async () => {
		const personId = await add("王大明");
		const vector = embedding({ 0: 1 });
		const photoId = await insertPhoto(ctx, { personId });
		const faceId = await insertFace(ctx, vector, { photoId });
		await insertFace(ctx, vector, { personId, model: "v2" });
		await inTx((tx) => rejectFace(tx, at(), faceId, [personId]));
		engine.model = "v2";
		engine.next({ vector });
		expect(await scanPersonPhoto(ctx, photoId, "job")).toEqual({
			faceIds: [faceId],
			suggestions: [],
		});
		expect((await getPersonPhoto(ctx.db, photoId)).faces).toMatchObject([
			{ id: faceId, personId: null },
		]);
		expect(await questions()).toEqual([]);
		expect(
			await ctx.db
				.selectFrom("face_rejection")
				.select("person_id")
				.where("face_id", "=", faceId)
				.execute(),
		).toEqual([{ person_id: personId }]);
	});

	it("counts a matched unclaimed face as a solo portrait when the other face disappears", async () => {
		const personId = await add("王大明");
		const vector = embedding({ 0: 1 });
		engine.next({ vector }, { vector, x: 54 });
		const { photo } = await addPersonPhoto(
			ctx,
			{ bytes: await photoBytes(), personId, cardId: null },
			"owner",
		);
		engine.model = "v2";
		engine.next({ vector });
		await scanPersonPhoto(ctx, photo.id, "job");
		expect((await getPersonPhoto(ctx.db, photo.id)).faces).toMatchObject([
			{ id: photo.faces[0]?.id, personId },
		]);
	});

	it("rolls back a partial rescan and retries the whole picture", async () => {
		const personId = await add("王大明");
		const vector = embedding({ 0: 1 });
		engine.next({ vector });
		const { photo } = await addPersonPhoto(
			ctx,
			{ bytes: await photoBytes(), personId, cardId: null },
			"owner",
		);
		engine.model = "v2";
		engine.next({ vector, x: 7 }, { vector: new Float32Array(1), x: 50 });
		await expect(scanPersonPhoto(ctx, photo.id, "job")).rejects.toMatchObject({ code: "internal" });
		expect(await getPersonPhoto(ctx.db, photo.id)).toEqual(photo);
		expect(await confirmedFaceCounts(ctx.db, engine.model)).toEqual({
			current: 0,
			pending: 1,
			unmatched: 0,
		});
		expect(
			await ctx.db.selectFrom("change_log").select("id").where("action", "=", "reembed").execute(),
		).toEqual([]);
		engine.next({ vector, x: 7 }, { vector, x: 50 });
		const result = await scanPersonPhoto(ctx, photo.id, "job");
		expect(result.faceIds).toHaveLength(2);
		expect(result.faceIds[0]).toBe(photo.faces[0]?.id);
		expect(result.suggestions[0]?.faceId).toBe(result.faceIds[1]);
	});

	it("rescans printed portraits once per model and excludes weak detections and missed claims", async () => {
		const personId = await add("王大明");
		const card = await createCard(ctx, { front: await renderTestCard() });
		const image = await frontCrop(ctx, card.id);
		const vector = embedding({ 0: 1 });
		engine.next({ vector, score: 0.85 }, { vector, x: 5, score: 0.9 });
		const ids = await detectCardImageFaces(ctx, image);
		expect(ids).toHaveLength(1);
		const first = ids[0];
		if (!first) throw new Error("face missing");
		await inTx((tx) => assignFace(tx, at(), first, personId, { actor: "owner" }));
		const next = embedding({ 1: 1 });
		engine.model = "v2";
		engine.next({ vector: next, x: 6, score: 0.9 }, { vector, x: 56 });
		expect(await detectCardImageFaces(ctx, image)).toHaveLength(2);
		expect(await detectCardImageFaces(ctx, image)).toEqual([]);
		expect((await getCardFaces(ctx.db, card.id)).printed).toMatchObject([
			{ id: first, personId, box: { x: 6 }, source: "card_image" },
			{ personId: null, box: { x: 56 } },
		]);
		expect(await matchEmbedding(ctx.db, next, { ...options, model: engine.model })).toMatchObject([
			{ faceId: first, personId },
		]);
		engine.model = "v3";
		engine.next({ vector: next, x: 6, score: 0.89 });
		expect(await detectCardImageFaces(ctx, image)).toEqual([]);
		expect((await getCardFaces(ctx.db, card.id)).printed).toMatchObject([{ id: first, personId }]);
		expect(await matchFace(ctx.db, first)).toEqual([]);
		expect(await confirmedFaceCounts(ctx.db, engine.model)).toEqual({
			current: 0,
			pending: 0,
			unmatched: 1,
		});
	});

	it("answers “who is this?” from a photo without keeping the photo", async () => {
		const wang = await add("王大明");
		const lin = await add("林小美");
		await insertFace(ctx, embedding({ 0: 1 }), { personId: wang });
		await insertFace(ctx, embedding({ 1: 1 }), { personId: lin });
		const photos = async () =>
			(await ctx.db.selectFrom("person_photo").select("id").execute()).length;
		const blobs = async () => (await ctx.db.selectFrom("blob").select("sha256").execute()).length;
		const before = [await photos(), await blobs()];

		engine.next(
			{ vector: towards(1, 0.9, 70), size: 20 },
			{ vector: towards(0, 0.95, 71), size: 60 },
			{ vector: embedding({ 90: 1 }), size: 10 },
		);
		const result = await findByFace(ctx, await photoBytes(60));
		// Largest face first.
		expect(result.faces.map((face) => face.candidates.map((c) => c.personId))).toEqual([
			[wang],
			[lin],
			[],
		]);
		expect(result.faces[0]?.candidates[0]?.similarity).toBeCloseTo(0.95, 5);
		expect([await photos(), await blobs()]).toEqual(before);
	});

	it("deletes a photo with its faces, their questions and the avatar that used one", async () => {
		const wang = await add("王大明");
		const lin = await add("林小美");
		await insertFace(ctx, embedding({ 5: 1 }), { personId: lin });
		engine.next({ vector: embedding({ 0: 1 }) });
		const { photo } = await addPersonPhoto(
			ctx,
			{ bytes: await photoBytes(70), personId: wang, cardId: null },
			"owner",
		);
		const faceId = photo.faces[0]?.id ?? "";
		await setAvatar(ctx, wang, faceId, "owner");
		await inTx((tx) => rejectFace(tx, at(), faceId, [lin]));

		await deletePersonPhoto(ctx, photo.id, "owner");
		const after = await getPerson(ctx.db, wang);
		expect(after.photos).toEqual([]);
		expect(after.faces).toEqual([]);
		expect(after.avatarFaceId).toBeNull();
		expect(await ctx.db.selectFrom("face_rejection").selectAll().execute()).toEqual([]);
		const log = await ctx.db
			.selectFrom("change_log")
			.select("before_json")
			.where("action", "=", "delete_photo")
			.executeTakeFirstOrThrow();
		expect(JSON.parse(log.before_json ?? "{}")).toMatchObject({
			personId: wang,
			originalSha: photo.originalSha,
			faces: [{ id: faceId, personId: wang }],
		});
		await expect(deletePersonPhoto(ctx, photo.id, "owner")).rejects.toMatchObject({
			code: "not_found",
		});
	});
});

it("says why there is no face engine, so the owner knows what to do", async ({
	onTestFinished,
}) => {
	const photo = await photoBytes(43);

	const off = await createTestRuntime({ MYNETWORK_FACE_MODELS: "off" });
	onTestFinished(() => off.dispose());
	await expect(findByFace(off.ctx, photo)).rejects.toMatchObject({
		code: "not_configured",
		message: expect.stringContaining("MYNETWORK_FACE_MODELS=off"),
		details: { faceModels: "off" },
	});

	// Only the model provision changes. Reopen the same installation for both manual cases.
	await off.close();
	const config = { ...off.config, faceModels: "manual" as const };

	// Models that are there but cannot be used.
	const broken = await createRuntime(config, {
		...off.storage,
		faceModels: createFaceProvision({
			modelDir: "/nowhere",
			mode: "manual",
			log: off.ctx.log,
			files: [],
			createEngine: async () => {
				throw new Error("the runtime could not be started");
			},
		}),
	});
	try {
		expect(await broken.ctx.faceModels.load()).toBeNull();
		await expect(findByFace(broken.ctx, photo)).rejects.toMatchObject({
			code: "not_configured",
			message: expect.stringContaining("could not be loaded"),
			details: { faceModels: "failed" },
		});
		expect(broken.ctx.faceModels.status().error).toBe("internal: the runtime could not be started");
	} finally {
		await broken.close();
	}

	// A download that has not finished.
	let started!: () => void;
	let finish!: () => void;
	const downloading = new Promise<void>((resolve) => {
		started = resolve;
	});
	const downloaded = new Promise<void>((resolve) => {
		finish = resolve;
	});
	const fetching = await createRuntime(config, {
		...off.storage,
		faceModels: createFaceProvision({
			modelDir: "/nowhere",
			mode: "manual",
			log: off.ctx.log,
			files: [{ name: "one", url: "http://127.0.0.1:9/one", sha256: "", bytes: 1, licence: "" }],
			createEngine: async () => new ScriptedFaceEngine(),
			download: () => {
				started();
				return downloaded;
			},
		}),
	});
	onTestFinished(() => fetching.close());
	const installing = fetching.ctx.faceModels.install();
	try {
		await Promise.race([downloading, installing]);
		expect(fetching.ctx.faceModels.status().state).toBe("downloading");
		await expect(findByFace(fetching.ctx, photo)).rejects.toMatchObject({
			code: "not_configured",
			message: expect.stringContaining("still being downloaded"),
			details: { faceModels: "downloading" },
		});
	} finally {
		finish();
		await installing;
	}
	// Once they are there, the same question is answered.
	expect(await findByFace(fetching.ctx, photo)).toEqual({ faces: [] });
}, 90_000);
