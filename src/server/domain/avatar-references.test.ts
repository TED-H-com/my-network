import { afterEach, beforeEach, expect, it } from "vitest";
import {
	embedding,
	frontCrop,
	insertFace,
	insertPhoto,
	ScriptedFaceEngine,
} from "../../../test/helpers/faces.ts";
import { renderTestCard } from "../../../test/helpers/images.ts";
import { person } from "../../../test/helpers/people.ts";
import { createTestRuntime, type TestRuntime } from "../../../test/helpers/runtime.ts";
import { editFromDetail } from "../../shared/edit.ts";
import type { PersonDetail } from "../../shared/model.ts";
import { reviewSubject } from "../../shared/review.ts";
import type { AppContext } from "../context.ts";
import { createCard, setCardSide } from "./cards.ts";
import {
	applyFaceDecision,
	deletePersonPhoto,
	detectCardImageFaces,
	removeUnmatchedFace,
	scanPersonPhoto,
	setAvatar,
} from "./faces.ts";
import { deleteCard, deletePerson } from "./lifecycle.ts";
import { mergePeople, undoMergePeople } from "./merge.ts";
import { getPerson, savePerson } from "./people.ts";
import { snapshotPersonEdit } from "./people-read.ts";
import { openReviewItem } from "./review.ts";
import { answerReviewItem } from "./review-actions.ts";

let runtime: TestRuntime;
let ctx: AppContext;
let engine: ScriptedFaceEngine;
const actor = "owner";
const vector = embedding({ 0: 1 });
const at = "2026-12-26T23:59:59.999Z";

beforeEach(async () => {
	engine = new ScriptedFaceEngine();
	runtime = await createTestRuntime({}, { now: () => new Date(at), faces: engine });
	ctx = runtime.ctx;
});
afterEach(async () => runtime.dispose());

const add = async (latin: string) =>
	(await savePerson(ctx, null, { edit: person({ latin }), baseUpdatedAt: null }, actor)).id;
const get = (id: string) => getPerson(ctx.db, id);
const saveNote = (p: PersonDetail) =>
	savePerson(
		ctx,
		p.id,
		{ edit: { ...editFromDetail(p), note: "Met at lunch" }, baseUpdatedAt: p.updatedAt },
		actor,
	);

async function storedChoice(id: string) {
	return (
		await ctx.db
			.selectFrom("person")
			.select("avatar_face_id")
			.where("id", "=", id)
			.executeTakeFirstOrThrow()
	).avatar_face_id;
}

// Simulate choices stored before this fix, when a face could move or disappear independently.
async function legacyChoice(id: string, faceId: string) {
	await ctx.db.updateTable("person").set({ avatar_face_id: faceId }).where("id", "=", id).execute();
}

async function expectCleared(before: PersonDetail) {
	expect(await storedChoice(before.id)).toBeNull();
	await expect(saveNote(before)).rejects.toMatchObject({ code: "conflict", status: 409 });
	const current = await get(before.id);
	expect(Date.parse(current.updatedAt)).toBeGreaterThan(Date.parse(before.updatedAt));
	expect(current.avatarFaceId).toBeNull();
	expect((await saveNote(current)).note).toBe("Met at lunch");
}

it("clears the previous owner's avatar when Review moves a confirmed face", async () => {
	const a = await add("Pat");
	const b = await add("Sam");
	const faceId = await insertFace(ctx, vector, { personId: a });
	await setAvatar(ctx, a, faceId, actor);
	const before = await get(a);
	const item = await openReviewItem(ctx.db, at, {
		kind: "face_match",
		subjectKey: reviewSubject.faceMatch(faceId),
		payload: { faceId, candidates: [{ personId: b, similarity: 0.9 }] },
	});
	expect.assert(item);
	await answerReviewItem(ctx, item, { action: "assign_face", personId: b }, actor);
	expect((await get(b)).faces.map((face) => face.id)).toContain(faceId);
	await expectCleared(before);
});

it("clears a printed avatar and advances all affected people when deleting a card", async () => {
	const card = await createCard(ctx, { front: await renderTestCard() });
	engine.next({ vector });
	const [faceId] = await detectCardImageFaces(ctx, await frontCrop(ctx, card.id));
	expect.assert(faceId);
	const owner = await add("Pat");
	await applyFaceDecision(ctx, faceId, { action: "assign", personId: owner }, actor);
	await setAvatar(ctx, owner, faceId, actor);
	const stale = await add("Sam");
	await legacyChoice(stale, faceId);
	const other = await add("Lee");
	const photoId = await insertPhoto(ctx, { cardId: card.id });
	await insertFace(ctx, vector, { photoId, personId: other });
	const portraitOwner = await add("Alex");
	const portrait = await insertFace(ctx, vector, { photoId, personId: portraitOwner });
	await setAvatar(ctx, portraitOwner, portrait, actor);
	const retained = await add("Jo");
	const keptPhoto = await insertPhoto(ctx, { cardId: card.id, personId: retained });
	const keptFace = await insertFace(ctx, vector, { photoId: keptPhoto, personId: retained });
	await setAvatar(ctx, retained, keptFace, actor);
	const before = await Promise.all([owner, stale, other, portraitOwner].map(get));
	const kept = await get(retained);
	await deleteCard(ctx, card.id, actor);
	for (const p of before) await expectCleared(p);
	expect(await get(retained)).toMatchObject({ avatarFaceId: keptFace, updatedAt: kept.updatedAt });
});

it("clears a legacy choice when a rescan discards an unclaimed face", async () => {
	const id = await add("Pat");
	const photoId = await insertPhoto(ctx, { facesModel: "old" });
	const faceId = await insertFace(ctx, vector, { photoId, model: "old" });
	await legacyChoice(id, faceId);
	const before = await get(id);
	await scanPersonPhoto(ctx, photoId, actor);
	await expectCleared(before);
});

it("clears a legacy choice when replacing a card picture discards an unclaimed face", async () => {
	const id = await add("Pat");
	const card = await createCard(ctx, { front: await renderTestCard() });
	engine.next({ vector });
	const [faceId] = await detectCardImageFaces(ctx, await frontCrop(ctx, card.id));
	expect.assert(faceId);
	await legacyChoice(id, faceId);
	const before = await get(id);
	await setCardSide(ctx, card.id, "front", await renderTestCard(), actor);
	await expectCleared(before);
});

it("clears another person's avatar when erasing the photo owner and their photos", async () => {
	const a = await add("Pat");
	const b = await add("Sam");
	const photoId = await insertPhoto(ctx, { personId: a });
	const faceId = await insertFace(ctx, vector, { photoId, personId: b });
	await setAvatar(ctx, b, faceId, actor);
	const before = await get(b);
	await deletePerson(ctx, a, { deleteCards: true }, actor);
	await expectCleared(before);
});

it.each(["missing", "unclaimed", "reassigned"])(
	"uses the automatic avatar for a legacy choice when the face is %s",
	async (kind) => {
		const id = await add("Pat");
		const own = await insertFace(ctx, vector, { personId: id });
		const faceId =
			kind === "missing"
				? "gone"
				: await insertFace(ctx, vector, {
						personId: kind === "unclaimed" ? null : await add("Sam"),
					});
		await legacyChoice(id, faceId);
		const detail = await get(id);
		expect(detail.avatarFaceId).toBeNull();
		expect(detail.faces[0]?.id).toBe(own);
		expect(detail.avatarSha).toBe(detail.faces[0]?.cropSha);
		expect(await snapshotPersonEdit(ctx.db, id)).toEqual(editFromDetail(detail));
		expect(await storedChoice(id)).toBe(faceId);
		await saveNote(detail);
		expect(await storedChoice(id)).toBeNull();
	},
);

it.each(["photo", "unmatched face"])(
	"clears a non-owner's legacy choice when deleting the %s",
	async (kind) => {
		const owner = await add("Pat");
		const id = await add("Sam");
		const photoId = await insertPhoto(ctx, { personId: owner });
		const faceId = await insertFace(ctx, vector, { personId: owner, photoId, model: "old" });
		await legacyChoice(id, faceId);
		const before = await get(id);
		if (kind === "photo") await deletePersonPhoto(ctx, photoId, actor);
		else await removeUnmatchedFace(ctx, faceId, actor);
		await expectCleared(before);
	},
);

it("refuses another person's face in both avatar selection and editor saves", async () => {
	const a = await get(await add("Pat"));
	const faceId = await insertFace(ctx, vector, { personId: await add("Sam") });
	await expect(setAvatar(ctx, a.id, faceId, actor)).rejects.toMatchObject({ code: "bad_request" });
	const edit = { ...editFromDetail(a), avatarFaceId: faceId };
	await expect(
		savePerson(ctx, a.id, { edit, baseUpdatedAt: a.updatedAt }, actor),
	).rejects.toMatchObject({ code: "bad_request" });
	expect(await storedChoice(a.id)).toBeNull();
});

it("returns the original avatar on undo and clears a later choice of a returning face", async () => {
	const kept = await add("Pat");
	const merged = await add("Sam");
	const first = await insertFace(ctx, vector, { personId: merged });
	const second = await insertFace(ctx, vector, { personId: merged });
	await setAvatar(ctx, merged, first, actor);
	await mergePeople(ctx, kept, merged, actor);
	expect(await storedChoice(merged)).toBeNull();
	expect(await storedChoice(kept)).toBe(first);
	await setAvatar(ctx, kept, second, actor);
	const before = await get(kept);
	await undoMergePeople(ctx, merged, actor);
	await expectCleared(before);
	expect(await storedChoice(merged)).toBe(first);
});

it.each(["kept", "merged"] as const)(
	"never revives the %s person's void choice when the merge brings its face over",
	async (holder) => {
		const kept = await add("Pat");
		const merged = await add("Sam");
		// The face moved to the other person before this fix and left the choice behind.
		const faceId = await insertFace(ctx, vector, { personId: holder === "kept" ? merged : kept });
		await legacyChoice(holder === "kept" ? kept : merged, faceId);
		await mergePeople(ctx, kept, merged, actor);
		const after = await get(kept);
		expect(after.faces.map((face) => face.id)).toContain(faceId);
		expect(after.avatarFaceId).toBeNull();
		expect(await storedChoice(kept)).toBeNull();
	},
);

it("advances the photo owner when one of their photos goes away without their faces", async () => {
	const owner = await get(await add("Pat"));
	const photoId = await insertPhoto(ctx, { personId: owner.id });
	await insertFace(ctx, vector, { photoId, personId: await add("Sam") });
	const before = await get(owner.id);
	await deletePersonPhoto(ctx, photoId, actor);
	await expect(saveNote(before)).rejects.toMatchObject({ code: "conflict", status: 409 });
	expect((await saveNote(await get(owner.id))).note).toBe("Met at lunch");
});

it("restores a legacy merge's hidden choice only when its face returns", async () => {
	const kept = await add("Pat");
	const merged = await add("Sam");
	const faceId = await insertFace(ctx, vector, { personId: merged });
	await mergePeople(ctx, kept, merged, actor);
	// Earlier merges kept this choice on the hidden row instead of in the log.
	await legacyChoice(merged, faceId);
	await undoMergePeople(ctx, merged, actor);
	expect(await storedChoice(merged)).toBe(faceId);
});

it("does not restore an avatar reassigned to a third person during a merge", async () => {
	const kept = await add("Pat");
	const merged = await add("Sam");
	const faceId = await insertFace(ctx, vector, { personId: merged });
	await setAvatar(ctx, merged, faceId, actor);
	await mergePeople(ctx, kept, merged, actor);
	await applyFaceDecision(ctx, faceId, { action: "assign", personId: await add("Lee") }, actor);
	await undoMergePeople(ctx, merged, actor);
	expect(await storedChoice(merged)).toBeNull();
	expect(await storedChoice(kept)).toBeNull();
});
