import { createWriteStream } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from "vitest";
import { draft, draftIdentity, relationship } from "../../../test/helpers/drafts.ts";
import {
	checkFaceStep,
	embedding,
	expectOpenFaceMatches,
	frontCrop,
	insertFace,
	insertPhoto,
	ScriptedFaceEngine,
} from "../../../test/helpers/faces.ts";
import { signedInApp } from "../../../test/helpers/http.ts";
import { renderTestCard } from "../../../test/helpers/images.ts";
import { legacyPersonMerge } from "../../../test/helpers/legacy-merge.ts";
import { identity, person } from "../../../test/helpers/people.ts";
import { createTestRuntime, type TestRuntime } from "../../../test/helpers/runtime.ts";
import { bilingual, EMPTY_BILINGUAL } from "../../shared/bilingual.ts";
import type { IdentityEdit } from "../../shared/edit.ts";
import { newId } from "../../shared/ids.ts";
import { reviewSubject } from "../../shared/review.ts";
import { reviewAnswerResultSchema, reviewListSchema } from "../../shared/review-answer.ts";
import { restoreBackup } from "../backup/index.ts";
import type { AppContext } from "../context.ts";
import { restoreInstallationBackup, schemaVersion, writeInstallationBackup } from "./backup.ts";
import { createCard } from "./cards.ts";
import { confirmCard, detachCard, resolveTitleHistory } from "./confirm.ts";
import {
	applyFaceDecision,
	deletePersonPhoto,
	detectCardImageFaces,
	matchFace,
	removeUnmatchedFace,
	suggestForFace,
} from "./faces.ts";
import { archivePerson, deleteCard, deletePerson, restorePerson } from "./lifecycle.ts";
import { mergeIdentities, mergePeople, undoMergeIdentities, undoMergePeople } from "./merge.ts";
import { savePerson } from "./people.ts";
import { snapshotPersonEdit } from "./people-read.ts";
import {
	getReviewRow,
	openReviewItem,
	type ReviewChange,
	reviewPayload,
	toReviewItem,
} from "./review.ts";
import { answerReviewItem } from "./review-actions.ts";

let runtime: TestRuntime;
let ctx: AppContext;
const actor = "owner";
beforeEach(async () => {
	runtime = await createTestRuntime();
	ctx = runtime.ctx;
});
afterEach(async () => {
	await runtime.dispose();
});

const add = async (latin: string, ...identities: IdentityEdit[]) =>
	(
		await savePerson(
			ctx,
			null,
			{ edit: person({ latin }, { identities }), baseUpdatedAt: null },
			actor,
		)
	).id;
const card = async () => (await createCard(ctx, { front: await renderTestCard() })).id;
const confirm = (
	cardId: string,
	personId: string,
	roles: ReturnType<typeof draftIdentity>[] = [],
	introducerPersonId: string | null = null,
) =>
	confirmCard(
		ctx,
		cardId,
		{
			draft: draft({}, roles),
			personId,
			isSelf: false,
			baseUpdatedAt: null,
			relationship: relationship({ introducerPersonId }),
			faceIds: [],
		},
		actor,
	);
const merge = (source: string, keeper: string) =>
	checkFaceStep(ctx, mergePeople(ctx, keeper, source, actor));
const undo = (source: string) => checkFaceStep(ctx, undoMergePeople(ctx, source, actor));
const detach = (id: string) =>
	checkFaceStep(ctx, detachCard(ctx, id, { removeAdded: false }, actor));
const erase = (id: string, deleteCards = false) =>
	checkFaceStep(ctx, deletePerson(ctx, id, { deleteCards }, actor));
const questions = () => ctx.db.selectFrom("review_item").selectAll().orderBy("id").execute();
const question = (id: string) => getReviewRow(ctx.db, id);
const dismiss = (id: string) => answerReviewItem(ctx, id, { action: "dismiss" }, actor);
async function record(group: string, entity = "merge") {
	const row = await ctx.db
		.selectFrom("change_log")
		.select("after_json")
		.where("group_id", "=", group)
		.where("entity_type", "=", entity)
		.executeTakeFirstOrThrow();
	expect.assert(row.after_json);
	return JSON.parse(row.after_json);
}
// Convert the two real snapshots and the live row to the old move-only
// representation, including paths inherited from a previous legacy merge.
async function legacyFaceMerge(source: string, keeper: string) {
	const result = await merge(source, keeper);
	const saved = await record(result.mergeId);
	for (const change of saved.reviewChanges) {
		const prior = JSON.parse(change.before.payload_json);
		const moved = JSON.parse(change.after.payload_json);
		change.candidateMove = newId();
		const sources = prior.candidateSources ?? prior.candidates;
		moved.candidateSources = sources.map(
			({
				personId,
				similarity,
				moves = [],
			}: {
				personId: string;
				similarity: number;
				moves?: string[];
			}) =>
				personId === source
					? { personId: keeper, similarity, moves: [...moves, change.candidateMove] }
					: { personId, similarity, moves },
		);
		if (prior.candidateSources?.[0]?.evidenceFaceId) delete prior.candidateSources;
		change.before.payload_json = JSON.stringify(prior);
		change.after.payload_json = JSON.stringify(moved);
		await ctx.db
			.updateTable("review_item")
			.set({ payload_json: change.after.payload_json })
			.where("id", "=", change.before.id)
			.execute();
	}
	await ctx.db
		.updateTable("change_log")
		.set({ after_json: JSON.stringify(saved) })
		.where("group_id", "=", result.mergeId)
		.where("entity_type", "=", "merge")
		.execute();
	await expectOpenFaceMatches(ctx);
	return { ...result, reviewChanges: saved.reviewChanges as typeof result.reviewChanges };
}
const vec = embedding({ 1: 1 });
it("removes the erased person's hidden similarity from a dismissed question and a fresh backup", async () => {
	const a = await add("Ana"),
		b = await add("Ben"),
		d = await add("Dan"),
		e = await add("Eva");
	await insertFace(ctx, vec, { personId: b });
	await insertFace(ctx, embedding({ 1: 0.81, 2: 0.55 }), { personId: a });
	const ask = async () => {
		const face = await insertFace(ctx, vec);
		await checkFaceStep(ctx, suggestForFace(ctx.db, ctx.now().toISOString(), face));
		return ctx.db
			.selectFrom("review_item")
			.selectAll()
			.where("subject_key", "=", reviewSubject.faceMatch(face))
			.executeTakeFirstOrThrow();
	};
	const closed = await ask();
	const original = reviewPayload(closed, "face_match").candidates;
	expect(original.map((p) => p.personId)).toEqual([b, a]);
	const score = original[1]?.similarity;
	expect.assert(score);
	// The third match applies only to the second subject.
	await checkFaceStep(
		ctx,
		applyFaceDecision(
			ctx,
			reviewPayload(closed, "face_match").faceId,
			{ action: "reject", personIds: [d] },
			actor,
		),
	);
	await insertFace(ctx, embedding({ 1: 0.6, 2: 0.8 }), { personId: d });
	const open = await ask();
	const merged = await legacyFaceMerge(a, b);
	const markers = merged.reviewChanges?.map((change) => change.candidateMove);
	expect.assert(markers && markers.length === 2 && markers.every(Boolean));
	const moved = await question(closed.id);
	const displayed = toReviewItem(moved);
	expect(displayed.payload.candidates).toEqual([original[0]]);
	await answerReviewItem(
		ctx,
		closed.id,
		{ action: "dismiss", revision: displayed.revision },
		actor,
	);
	expect((await question(closed.id)).payload_json).toEqual(moved.payload_json);
	await expectOpenFaceMatches(ctx);
	const other = await legacyFaceMerge(d, e);
	const snapshot = await question(open.id);
	expect(JSON.stringify(await record(other.mergeId))).toContain(String(score));
	await undo(a);
	// Recreate the stale paths stored by older installations after dismissal
	// or undo on a detached card. Neither payload names Ana anymore.
	for (const row of [moved, snapshot])
		await ctx.db
			.updateTable("review_item")
			.set({ payload_json: row.payload_json })
			.where("id", "=", row.id)
			.execute();
	await erase(a);
	const retained = await question(closed.id);
	expect(retained.status).toBe("dismissed");
	expect(toReviewItem(retained).payload).toEqual(displayed.payload);
	const pending = await question(open.id);
	expect(pending.status).toBe("open");
	expect(reviewPayload(pending, "face_match").candidates).toMatchObject([
		{ personId: b },
		{ personId: e },
	]);
	const history = (db: AppContext["db"]) =>
		db.selectFrom("change_log").selectAll().orderBy("id").execute();
	const logs = await history(ctx.db);
	const path = resolve(runtime.dataDir, "questions.zip");
	await writeInstallationBackup(ctx, createWriteStream(path));
	const fresh = await createTestRuntime();
	onTestFinished(() => fresh.dispose());
	await restoreBackup(fresh.ctx, path, { schemaVersion: schemaVersion(fresh.ctx.dialect) });
	await expectOpenFaceMatches(fresh.ctx);
	expect(await getReviewRow(fresh.ctx.db, closed.id)).toEqual(retained);
	expect(await getReviewRow(fresh.ctx.db, open.id)).toEqual(pending);
	expect(await history(fresh.ctx.db)).toEqual(logs);
	for (const text of [retained.payload_json, pending.payload_json, JSON.stringify(logs)]) {
		expect.soft(text).not.toContain(String(score));
		for (const marker of markers) expect.soft(text).not.toContain(marker);
	}
	await undo(d);
	expect(reviewPayload(await question(open.id), "face_match").candidates).toMatchObject([
		{ personId: b },
		{ personId: d },
	]);
});

it("removes a forwarded match and its last move when only the erased contact contributed it", async () => {
	const source = await add("Source"),
		keeper = await add("Keeper"),
		next = await add("Next"),
		other = await add("Other");
	await insertFace(ctx, embedding({ 1: 0.81, 2: 0.55 }), { personId: source });
	await insertFace(ctx, embedding({ 1: 0.6, 2: 0.8 }), { personId: other });
	await checkFaceStep(
		ctx,
		suggestForFace(ctx.db, ctx.now().toISOString(), await insertFace(ctx, vec)),
	);
	const [row] = await questions();
	expect.assert(row);
	const [first, second] = reviewPayload(row, "face_match").candidates;
	expect.assert(first && second);
	await legacyFaceMerge(source, keeper);
	const onward = await legacyFaceMerge(keeper, next);
	const marker = onward.reviewChanges?.[0]?.candidateMove;
	expect.assert(marker);
	await undo(keeper);
	await undo(source);
	await erase(source);
	const saved = JSON.stringify(await record(onward.mergeId));
	expect.soft(saved).not.toContain(String(first.similarity));
	expect(saved).not.toContain(marker);
	expect(reviewPayload(await question(row.id), "face_match").candidates).toEqual([second]);
});

describe("questions on a card returned to drafts", () => {
	it.each(["open", "assigned", "rejected"])(
		"keeps the third person's face match (%s)",
		async (state) => {
			const source = await add("Source"),
				third = await add("Third");
			await insertFace(ctx, vec, { personId: third });
			if (state === "rejected") await insertFace(ctx, vec, { personId: source });
			const id = await card();
			const photoId = await insertPhoto(ctx, { cardId: id });
			const face = await insertFace(ctx, vec, { photoId });
			await checkFaceStep(ctx, confirm(id, source));
			await checkFaceStep(ctx, suggestForFace(ctx.db, ctx.now().toISOString(), face));
			const [match] = await questions();
			expect.assert(match);
			expect(match).toMatchObject({ kind: "face_match", card_id: id, person_id: null });
			if (state === "assigned")
				await applyFaceDecision(ctx, face, { action: "assign", personId: third }, actor);
			if (state === "rejected")
				await answerReviewItem(ctx, match.id, { action: "reject_face" }, actor);
			await expectOpenFaceMatches(ctx);
			const before = await question(match.id);
			await erase(source);
			const kept = await question(match.id);
			if (state === "rejected") {
				expect(before.resolution_json).toContain(source);
				expect(kept.resolution_json).toEqual(JSON.stringify({ rejected: [third] }));
				expect(reviewPayload(kept, "face_match").candidates).toEqual([
					{ personId: third, similarity: 1 },
				]);
			} else expect(kept).toEqual(before);
		},
	);

	it("preserves the keeper's checked reading when the card returns to the source", async () => {
		const source = await add("Source"),
			keeper = await add("Keeper");
		const cardId = await card();
		await confirmCard(
			ctx,
			cardId,
			{
				draft: draft({ latin: "Printed name" }, [], {
					uncertain: [{ path: "person.name.latin", reason: "blurred" }],
				}),
				personId: source,
				isSelf: false,
				baseUpdatedAt: null,
				relationship: relationship(),
				faceIds: [],
			},
			actor,
		);
		const { reviewItemIds } = await merge(source, keeper);
		const [id] = reviewItemIds;
		expect.assert(id);
		await answerReviewItem(ctx, id, { action: "checked" }, actor);
		await undo(source);
		const before = await question(id);
		expect(before).toMatchObject({ person_id: keeper, card_id: cardId, status: "resolved" });
		await erase(source);
		expect(await question(id)).toEqual(before);
		expect(
			await ctx.db
				.selectFrom("card")
				.select(["status", "person_id"])
				.where("id", "=", cardId)
				.executeTakeFirst(),
		).toEqual({ status: "draft", person_id: null });
	});

	it.each(["portrait", "print"])("removes a cardless match for a deleted %s", async (kind) => {
		const source = await add("Source"),
			third = await add("Third");
		const cardId = await card();
		await confirm(cardId, source);
		await insertFace(ctx, vec, { personId: third });
		const faces = new ScriptedFaceEngine();
		faces.next({ vector: vec });
		const faceId =
			kind === "portrait"
				? await insertFace(ctx, vec, { photoId: await insertPhoto(ctx, { cardId }) })
				: (await detectCardImageFaces({ ...ctx, faces }, await frontCrop(ctx, cardId)))[0];
		expect.assert(faceId);
		// A match can be keyed only by the face. No card FK will cascade.
		await openReviewItem(ctx.db, ctx.now().toISOString(), {
			kind: "face_match",
			subjectKey: reviewSubject.faceMatch(faceId),
			payload: { faceId, candidates: [{ personId: third, similarity: 1 }] },
		});
		await expectOpenFaceMatches(ctx);
		expect(await questions()).toMatchObject([{ card_id: null, person_id: null }]);
		await erase(source, true);
		expect(await questions()).toEqual([]);
	});
});

const acme = (department = "", ...titles: string[]) =>
	identity(
		{ latin: "Acme" },
		["Lead", ...titles].map((latin) => ({ latin })),
		{ department: bilingual("", department) },
	);
async function edit(personId: string) {
	const doc = await snapshotPersonEdit(ctx.db, personId);
	expect.assert(doc);
	return doc;
}
async function roleOf(personId: string) {
	const id = (await edit(personId)).identities[0]?.id;
	expect.assert(id);
	return id;
}
async function changeRole(personId: string, change: (role: IdentityEdit) => void) {
	const doc = await edit(personId);
	const [role] = doc.identities;
	expect.assert(role);
	change(role);
	await savePerson(ctx, personId, { edit: doc, baseUpdatedAt: null }, actor);
}
const printed = (identityId: string, title = "Lead") =>
	draftIdentity({ latin: "Acme" }, [{ latin: title }], {
		identityId,
		department: bilingual("", "Printed"),
	});
async function ask(personId: string, id?: string, title = "Lead") {
	const cardId = id ?? (await card());
	const role = await roleOf(personId);
	await confirm(cardId, personId, [printed(role, title)]);
	const row = await ctx.db
		.selectFrom("review_item")
		.selectAll()
		.where("card_id", "=", cardId)
		.where("kind", "=", "title_history")
		.where("status", "=", "open")
		.executeTakeFirstOrThrow();
	return { cardId, role, id: row.id };
}
const privateDept = "Source department";
describe("stored and printed values in title history", () => {
	async function removeRoles(personId: string) {
		const doc = await edit(personId);
		doc.identities = [];
		await savePerson(ctx, personId, { edit: doc, baseUpdatedAt: null }, actor);
	}

	it.each([true, false])(
		"clears merged title decisions and undo snapshots before backup (deleteCards %s)",
		async (deleteCards) => {
			const source = await add(
				"Ana",
				identity({ latin: "Acme" }, [{ latin: "Lead" }, { latin: "Private title" }], {
					department: bilingual("業務", "Sales"),
				}),
			);
			const keeper = await add("Ben", acme("Sales"));
			const old = await roleOf(source);
			const dated = await card();
			const date = "2025-03-12";
			await confirmCard(
				ctx,
				dated,
				{
					draft: draft({}, [draftIdentity({ latin: "Acme" }, [], { identityId: old })]),
					personId: source,
					baseUpdatedAt: null,
					faceIds: [],
					isSelf: false,
					relationship: relationship({ receivedDate: date }),
				},
				actor,
			);
			const moved = await ask(source, undefined, "Chair");
			const own = await ask(keeper);
			await merge(source, keeper);
			const pending = await ask(keeper);
			const ignored = await ask(keeper);
			// An independent merge captures both before and after copies of the open
			// questions. Undo it so erasure must also clean those historical copies.
			const third = await add("Cal");
			const onward = await merge(keeper, third);
			await undo(keeper);
			const copies = async (rt: TestRuntime) => {
				const log = await rt.ctx.db
					.selectFrom("change_log")
					.select("after_json")
					.where("action", "in", ["merge", "merge_identity"])
					.execute();
				return log
					.flatMap(({ after_json }) => {
						const snapshot = JSON.parse(after_json ?? "{}") as { reviewChanges?: ReviewChange[] };
						return (snapshot.reviewChanges ?? []).flatMap(({ before, after }) =>
							after ? [before, { ...before, ...after }] : [before],
						);
					})
					.filter((row) => row.kind === "title_history");
			};
			expect(onward.mergeId).toBeTruthy();
			const snapshots = await copies(runtime);
			expect(
				snapshots.filter((r) => r.id === pending.id && r.payload_json.includes(dated)),
			).toHaveLength(2);
			const client = await signedInApp(runtime);
			const items = async (status: string) =>
				reviewListSchema.parse(
					await (await client.request(`/api/review?kind=title_history&status=${status}`)).json(),
				).items;
			const open = await items("open");
			for (const { id } of [moved, own, ignored]) {
				const current = open.find((item) => item.id === id);
				expect.assert(current);
				expect(current.payload).toMatchObject({
					otherCardsLatestDate: date,
					department: { stored: bilingual("業務", "Sales") },
				});
				expect(JSON.stringify(current.payload)).toContain("Private title");
				const action = id === ignored.id ? "dismiss" : "title_history";
				const response = await client.request(`/api/review/${id}/answer`, {
					method: "POST",
					body: JSON.stringify({ action, decision: "keep_all", revision: current.revision }),
				});
				expect(response.status).toBe(200);
				expect(reviewAnswerResultSchema.parse(await response.json()).item.payload).toEqual(
					current.payload,
				);
				expect(reviewPayload(await question(id), "title_history")).toMatchObject({
					revision: expect.any(String),
					otherCardId: dated,
				});
			}
			await undo(source);
			await detach(moved.cardId);
			await confirm(moved.cardId, third);
			await erase(source, deleteCards);
			const verify = async (rt: TestRuntime) => {
				const saved = await rt.ctx.db
					.selectFrom("review_item")
					.selectAll()
					.where("kind", "=", "title_history")
					.execute();
				expect(saved.map((r) => r.id).sort()).toEqual(
					[moved.id, own.id, ignored.id, pending.id].sort(),
				);
				const history = await copies(rt);
				expect(history.filter((r) => r.id === pending.id)).toHaveLength(2);
				for (const row of [...saved, ...history]) {
					for (const privateValue of [dated, date, old, "Private title", "業務"])
						expect(row.payload_json).not.toContain(privateValue);
					expect(reviewPayload(row, "title_history").otherCardId).toBeUndefined();
				}
				const restored = await getReviewRow(rt.ctx.db, moved.id);
				expect(restored.resolution_json).toBe(JSON.stringify({ decision: "keep_all" }));
				expect(reviewPayload(restored, "title_history")).toMatchObject({
					department: { stored: bilingual("", "Sales"), card: bilingual("", "Printed") },
					added: [{ id: "", title: bilingual("", "Chair") }],
					otherCardsLatestDate: null,
				});
				const record = await rt.ctx.db
					.selectFrom("card")
					.select(["status", "person_id"])
					.where("id", "=", dated)
					.executeTakeFirst();
				expect(record).toEqual(deleteCards ? undefined : { status: "draft", person_id: null });
			};
			await verify(runtime);
			for (const status of ["open", "resolved", "dismissed"]) {
				const page = await items(status);
				expect(page).toHaveLength(status === "resolved" ? 2 : 1);
				for (const item of page) {
					expect(item.payload.otherCardsLatestDate).toBeNull();
					expect(item.payload.department).toMatchObject({
						stored: bilingual("", "Sales"),
						card: bilingual("", "Printed"),
					});
					expect(JSON.stringify(item.payload)).not.toContain("Private title");
				}
			}
			const path = join(runtime.dataDir, "questions.zip");
			await writeInstallationBackup(ctx, createWriteStream(path));
			const restored = await createTestRuntime();
			try {
				await restoreInstallationBackup(restored.ctx, path);
				await verify(restored);
			} finally {
				await restored.dispose();
			}
		},
	);
	it("removes a retired comparison of the keeper's former job on Cal's reassigned card", async () => {
		const source = await add(
			"Ana",
			identity({ latin: "Acme" }, [], { department: bilingual("", privateDept) }),
		);
		const keeper = await add("Ben", identity({ latin: "Acme" }, [{ latin: "Unprinted job" }]));
		const third = await add("Cal", acme("Cal department", "Unprinted job"));
		const { mergeId } = await merge(source, keeper);
		const { id, cardId } = await ask(keeper, undefined, "Chair");
		const original = await question(id);
		expect(reviewPayload(original, "title_history")).toMatchObject({
			department: { stored: bilingual("", privateDept) },
			notOnCard: [{ title: bilingual("", "Unprinted job") }],
		});
		await removeRoles(keeper);
		await undo(source);
		await detach(cardId);
		const cal = await ask(third, cardId, "Chair");
		const surviving = await question(cal.id);
		expect(surviving.payload_json).toContain("Unprinted job");
		expect(await question(id)).toMatchObject({
			status: "dismissed",
			person_id: null,
			resolution_json: JSON.stringify({ reason: "person_unmerge", mergeId }),
		});
		await erase(keeper, true);
		expect(
			await ctx.db
				.selectFrom("card")
				.select("person_id")
				.where("id", "=", cardId)
				.executeTakeFirstOrThrow(),
		).toEqual({ person_id: third });
		expect(await questions()).toEqual([surviving]);
	});

	it.each(["keep_all", "dismiss"])(
		"scrubs a removed role from a released %s comparison",
		async (answer) => {
			const source = await add("Ana", acme(privateDept, "Unprinted job"));
			const { id, cardId } = await ask(source, undefined, "Chair");
			if (answer === "keep_all") await resolveTitleHistory(ctx, id, "keep_all", actor);
			else await dismiss(id);
			await detach(cardId);
			await removeRoles(source);
			const before = await question(id);
			expect(before.person_id).toBeNull();
			expect(before.payload_json).toContain("Unprinted job");
			expect(before.payload_json).toContain(privateDept);
			if (answer === "keep_all") expect(before.resolution_json).toBe('{"decision":"keep_all"}');
			await erase(source, true);
			const kept = await question(id);
			expect(kept).toEqual({
				...before,
				subject_key: `replaced:${id}`,
				payload_json: expect.any(String),
			});
			expect(JSON.parse(kept.payload_json)).toEqual({
				identityId: "",
				organization: EMPTY_BILINGUAL,
				department: { stored: EMPTY_BILINGUAL, card: bilingual("", "Printed") },
				notOnCard: [],
				added: [{ id: "", title: bilingual("", "Chair") }],
				cardReceivedDate: null,
				otherCardsLatestDate: null,
			});
		},
	);

	describe("released title history after an onward merge", () => {
		it.each([
			{ field: "department", order: "middle", deletion: "BC" },
			{ field: "department", order: "last", deletion: "CB" },
			{ field: "title", order: "middle", deletion: "BC" },
			{ field: "title", order: "last", deletion: "CB" },
			...["BCD", "BDC", "CBD", "CDB", "DBC", "DCB"].map((deletion) => ({
				field: "department",
				order: deletion[0],
				deletion,
			})),
		])(
			"cleans the temporary $field when deleting the $order keeper first ($deletion)",
			async ({ field, deletion }) => {
				const a = await add("Ana Lin", acme("Original dept"));
				const b = await add("Ben Lee");
				const c = await add("Carol Chen");
				const d = deletion.includes("D") ? await add("Dana Wu") : null;
				const last = d ?? c;
				await merge(a, b);
				await merge(b, c);
				if (d) await merge(c, d);
				await expect(undo(a)).rejects.toMatchObject({ details: { reason: "later_person_merge" } });
				const temporary = field === "department" ? "私人部門" : "私人職稱";
				const setLocal = (value: string) =>
					changeRole(last, (role) => {
						const title = role.titles[0];
						expect.assert(title);
						const text = field === "department" ? role.department : title.title;
						text.local = value;
					});
				await setLocal(temporary);
				const { id, cardId, role } = await ask(last, undefined, "Chair");
				await resolveTitleHistory(ctx, id, "keep_all", actor);
				await detach(cardId);
				await setLocal("");
				if (d) await undo(c);
				await undo(b);
				await undo(a);
				const original = await edit(a);
				expect(original.identities[0]?.id).toBe(role);
				const row = await question(id);
				expect(row).toMatchObject({
					person_id: null,
					status: "resolved",
					resolution_json: '{"decision":"keep_all"}',
				});
				const payload = reviewPayload(row, "title_history");
				expect(payload).toMatchObject({
					identityId: role,
					department: {
						stored: bilingual(field === "department" ? temporary : "", "Original dept"),
						card: bilingual("", "Printed"),
					},
					notOnCard: [{ title: bilingual(field === "title" ? temporary : "", "Lead") }],
					added: [{ title: bilingual("", "Chair") }],
				});
				const before = await questions();
				const printedId = payload.added[0]?.id;
				expect.assert(printedId);
				let cleared = false;
				for (const key of deletion) {
					const keeper = key === "B" ? b : key === "C" ? c : d;
					expect.assert(keeper);
					await erase(keeper, true);
					if (keeper === last) cleared = true;
					// The new Chair row stayed with the last keeper on undo. Only
					// its write target disappears along with that keeper's script.
					const expected = cleared
						? {
								...row,
								payload_json: row.payload_json.replace(temporary, "").replace(printedId, ""),
							}
						: row;
					expect(await questions()).toEqual(
						before.map((item) => (item.id === id ? expected : item)),
					);
					expect(await edit(a)).toEqual(original);
					if (cleared) expect(JSON.stringify(await logs())).not.toContain(temporary);
				}
			},
		);

		it("preserves matching scripts in the survivor's open question and current role", async () => {
			const a = await add("Ana Lin", acme("Original dept"));
			const b = await add("Ben Lee");
			const c = await add("Carol Chen");
			const set = (personId: string, department: string, title: string, latin = "Lead") =>
				changeRole(personId, (role) => {
					const lead = role.titles[0];
					expect.assert(lead);
					role.department.local = department;
					lead.title = bilingual(title, latin);
				});
			await merge(a, b);
			await merge(b, c);
			await set(c, "研發部", "主管");
			const { id, cardId } = await ask(c, undefined, "Chair");
			await resolveTitleHistory(ctx, id, "keep_all", actor);
			await detach(cardId);
			await set(c, "", "");
			await undo(b);
			await undo(a);
			const row = await question(id);
			const chairId = reviewPayload(row, "title_history").added[0]?.id;
			expect.assert(chairId);
			await erase(b, true);
			expect(await questions()).toEqual([row]);
			// Reuse both scripts in a later comparison. Only the department
			// is still on the role when the last keeper goes.
			await set(a, "研發部", "主管");
			const own = await ask(a, undefined, "Advisor");
			// Lead must also survive in the old answer once the current title changes.
			await set(a, "研發部", "", "Manager");
			const open = await question(own.id);
			expect(open).toMatchObject({ person_id: a, status: "open" });
			expect(open.payload_json).toContain("主管");
			const original = await edit(a);
			await erase(c, true);
			expect(await questions()).toEqual([
				{ ...row, payload_json: row.payload_json.replace("主管", "").replace(chairId, "") },
				open,
			]);
			expect(await edit(a)).toEqual(original);
		});

		it("cleans both saved copies in a surviving onward merge after the middle keeper goes", async () => {
			const a = await add("Ana Lin", acme("Original dept"));
			const b = await add("Ben Lee");
			const c = await add("Carol Chen");
			const d = await add("Dana Wu");
			const e = await add("Eli Ho");
			await merge(a, b);
			await merge(b, c);
			const set = (local: string) =>
				changeRole(c, (role) => {
					role.department.local = local;
				});
			await set("私人部門");
			const { id, cardId } = await ask(c, undefined, "Chair");
			// Move the open question twice so a copy survives on a merge
			// between two contacts who are both staying.
			await merge(c, d);
			const { mergeId } = await merge(d, e);
			await undo(d);
			await undo(c);
			await resolveTitleHistory(ctx, id, "keep_all", actor);
			await detach(cardId);
			await set("");
			await undo(b);
			await undo(a);
			const copies = async () => {
				const changes: ReviewChange[] = (await record(mergeId)).reviewChanges;
				const change = changes.find(({ before }) => before.id === id);
				expect.assert(change?.after);
				return [change.before.payload_json, change.after.payload_json];
			};
			const row = await question(id);
			const printedId = reviewPayload(row, "title_history").added[0]?.id;
			expect.assert(printedId);
			const original = await copies();
			for (const payload of original) expect(payload).toContain("私人部門");
			await erase(b, true);
			expect(await copies()).toEqual(original);
			expect(await questions()).toEqual([row]);
			await erase(c, true);
			const cleaned = (json: string) => json.replace("私人部門", "").replace(printedId, "");
			// Both snapshots are exact copies of the open question C sent
			// onward. Deletion drops that undo instruction, keeping the answer.
			expect((await record(mergeId)).reviewChanges).toEqual([]);
			expect(await questions()).toEqual([{ ...row, payload_json: cleaned(row.payload_json) }]);
			expect(JSON.stringify(await logs())).not.toContain("私人部門");
		});

		async function onward(temporaryDepartment = "") {
			const source = await add("Ana", acme("Original dept"));
			const keeper = await add("Ben");
			const next = await add("Colin");
			const [role] = (await edit(source)).identities;
			expect.assert(role?.id && role.titles[0]?.id);
			const original = {
				identityId: role.id,
				organization: bilingual("", "Acme"),
				department: { stored: role.department, card: bilingual("", "Printed") },
				notOnCard: [{ id: role.titles[0].id, title: bilingual("", "Lead") }],
				added: [{ title: bilingual("", "Chair") }],
			};
			await merge(source, keeper);
			const setLocal = (text: string) =>
				changeRole(keeper, (job) => {
					job.department.local = text;
				});
			if (temporaryDepartment) await setLocal(temporaryDepartment);
			await merge(keeper, next);
			const { id, cardId } = await ask(next, undefined, "Chair");
			await resolveTitleHistory(ctx, id, "keep_all", actor);
			await detach(cardId);
			await undo(keeper);
			if (temporaryDepartment) await setLocal("");
			const comparison = async () => {
				const row = await question(id);
				expect(row).toMatchObject({ person_id: null, resolution_json: '{"decision":"keep_all"}' });
				return reviewPayload(row, "title_history");
			};
			return { source, keeper, original, comparison };
		}

		it.each([
			["keeps the returned role and title when deleting the middle keeper", ""],
			["clears only the middle keeper's temporary department translation", "私人部門"],
		])("%s", async (_, temporaryDepartment) => {
			const { source, keeper, original, comparison } = await onward(temporaryDepartment);
			await undo(source);
			expect((await edit(source)).identities).toMatchObject([
				{
					id: original.identityId,
					department: bilingual("", "Original dept"),
					titles: original.notOnCard,
				},
			]);
			expect(await comparison()).toMatchObject({
				...original,
				department: { stored: bilingual(temporaryDepartment, "Original dept") },
			});
			await erase(keeper, true);
			expect(await comparison()).toMatchObject(original);
		});

		it.each(["keeper with the source still merged", "source after both undos"])(
			"clears the stored side when deleting the %s",
			async (owner) => {
				const { source, keeper, original, comparison } = await onward();
				const deleteSource = owner === "source after both undos";
				if (deleteSource) await undo(source);
				const target = deleteSource ? source : keeper;
				expect(await roleOf(target)).toBe(original.identityId);
				expect(await comparison()).toMatchObject(original);
				await erase(target, true);
				expect(await comparison()).toMatchObject({
					...original,
					identityId: "",
					organization: EMPTY_BILINGUAL,
					department: { stored: EMPTY_BILINGUAL, card: bilingual("", "Printed") },
					notOnCard: [],
				});
			},
		);
	});

	it.each(["department", "title"])(
		"clears only the temporary keeper %s on a released comparison",
		async (field) => {
			const source = await add("Ana", acme("Original dept"));
			const keeper = await add("Ben");
			await merge(source, keeper);
			const set = (value: string) =>
				changeRole(keeper, (role) => {
					const title = role.titles[0];
					expect.assert(title);
					const text = field === "department" ? role.department : title.title;
					text.latin = value;
				});
			await set("Keeper private");
			const { id, cardId } = await ask(keeper, undefined, "Chair");
			await resolveTitleHistory(ctx, id, "keep_all", actor);
			await detach(cardId);
			await set(field === "department" ? "Original dept" : "Lead");
			await undo(source);
			expect(JSON.stringify(await edit(source))).not.toContain("Keeper private");
			const before = await question(id);
			expect(before.payload_json).toContain("Keeper private");
			await erase(keeper, true);
			const after = await question(id);
			expect(after.resolution_json).toBe('{"decision":"keep_all"}');
			expect(after.payload_json).not.toContain("Keeper private");
			expect(reviewPayload(after, "title_history")).toMatchObject({
				organization: bilingual("", "Acme"),
				department: {
					stored: bilingual("", field === "department" ? "" : "Original dept"),
					card: bilingual("", "Printed"),
				},
				notOnCard: field === "title" ? [] : [{ title: bilingual("", "Lead") }],
				added: [{ id: "", title: bilingual("", "Chair") }],
			});
		},
	);

	it("keeps a released comparison created after undo with the same temporary department", async () => {
		const source = await add("Ana", acme("Original dept"));
		const keeper = await add("Ben");
		const set = (id: string, value: string) =>
			changeRole(id, (role) => {
				role.department.local = value;
			});
		await merge(source, keeper);
		await set(keeper, "研發部");
		await set(keeper, "");
		await undo(source);
		await set(source, "研發部");
		const { id, cardId } = await ask(source, undefined, "Chair");
		await resolveTitleHistory(ctx, id, "keep_all", actor);
		await detach(cardId);
		await set(source, "");
		await erase(keeper, true);
		expect(reviewPayload(await question(id), "title_history").department?.stored.local).toBe(
			"研發部",
		);
	});
	it("keeps the survivor's scripts when clearing a temporary keeper title translation", async () => {
		const source = await add("Ana", acme("Original dept"));
		const keeper = await add("Ben");
		await merge(source, keeper);
		await changeRole(keeper, (role) => {
			const title = role.titles[0];
			expect.assert(title);
			title.title.local = "私人職稱";
			role.department.local = "研發部";
		});
		const { id, cardId } = await ask(keeper, undefined, "Chair");
		await resolveTitleHistory(ctx, id, "keep_all", actor);
		await detach(cardId);
		await undo(source);
		await changeRole(source, (role) => {
			role.department.local = "研發部";
		});
		await erase(keeper);
		expect(reviewPayload(await question(id), "title_history")).toMatchObject({
			department: { stored: bilingual("研發部", "Original dept") },
			notOnCard: [{ title: bilingual("", "Lead") }],
			added: [{ title: bilingual("", "Chair") }],
		});
	});

	it.each(["keeper", "source", "keeper without role", "legacy keeper"])(
		"clears the deleted contact's titles on a returned role when deleting the %s",
		async (owner) => {
			const source = await add("Ana", acme(privateDept));
			const keeper = await add("Ben");
			await merge(source, keeper);
			if (owner === "legacy keeper") await legacyPersonMerge(ctx.db, source, "before snapshots");
			await changeRole(keeper, (role) => {
				role.titles.push({ id: null, title: bilingual("", "Keeper title"), isCurrent: true });
			});
			const { id, cardId } = await ask(keeper, undefined, "Chair");
			await resolveTitleHistory(ctx, id, "keep_all", actor);
			await detach(cardId);
			if (owner === "keeper without role") await removeRoles(keeper);
			else
				await changeRole(keeper, (role) => {
					role.titles = role.titles.filter((t) => t.title.latin === "Lead");
				});
			await undo(source);
			await removeRoles(source);
			const before = await question(id);
			const payload = reviewPayload(before, "title_history");
			expect(payload.notOnCard.map((t) => t.title.latin)).toEqual(["Lead", "Keeper title"]);
			if (owner === "source") {
				await erase(source, true);
				// The role is gone, so its whole stored side goes, including the
				// title the keeper typed while the role was theirs.
				expect(reviewPayload(await question(id), "title_history")).toEqual({
					...payload,
					blockIdentityId: undefined,
					identityId: "",
					organization: EMPTY_BILINGUAL,
					department: { stored: EMPTY_BILINGUAL, card: bilingual("", "Printed") },
					notOnCard: [],
				});
				return;
			}
			await erase(keeper, true);
			expect(await question(id)).toEqual({
				...before,
				payload_json: JSON.stringify({
					...payload,
					notOnCard: payload.notOnCard.slice(0, 1),
					added: [{ id: "", title: bilingual("", "Chair") }],
				}),
			});
			await erase(source, true);
			expect(reviewPayload(await question(id), "title_history")).toMatchObject({
				identityId: "",
				notOnCard: [],
				department: { stored: EMPTY_BILINGUAL, card: bilingual("", "Printed") },
			});
		},
	);

	it("clears a removed role created by undo before the next edit", async () => {
		const source = await add("Ana", acme(privateDept));
		const keeper = await add("Ben");
		await merge(source, keeper);
		const { id, cardId, role } = await ask(keeper, undefined, "Chair");
		await undo(source);
		const target = await roleOf(keeper);
		expect(target).not.toBe(role);
		expect(reviewPayload(await question(id), "title_history").identityId).toBe(target);
		await removeRoles(keeper);
		await detach(cardId);
		await erase(keeper, true);
		const kept = await question(id);
		expect(kept.subject_key).toBe(`replaced:${id}`);
		expect(reviewPayload(kept, "title_history")).toMatchObject({
			identityId: "",
			department: { stored: EMPTY_BILINGUAL, card: bilingual("", "Printed") },
			added: [{ id: "", title: bilingual("", "Chair") }],
		});
	});

	it("keeps a title the keeper typed after the undo when the source's old answer is scrubbed", async () => {
		const source = await add("Ana", acme(privateDept, "Director"));
		const keeper = await add("Ben", acme());
		const { id, cardId } = await ask(source);
		await resolveTitleHistory(ctx, id, "keep_all", actor);
		await detach(cardId);
		await merge(source, keeper);
		await undo(source);
		await removeRoles(source);
		await changeRole(keeper, (role) => {
			role.titles.push({ id: null, title: bilingual("", "Director"), isCurrent: true });
		});
		const own = await ask(keeper, cardId);
		const before = await question(own.id);
		expect(before.payload_json).toContain("Director");
		await erase(source, true);
		expect(await question(own.id)).toEqual(before);
		expect(reviewPayload(await question(id), "title_history")).toMatchObject({
			identityId: "",
			department: { stored: EMPTY_BILINGUAL, card: bilingual("", "Printed") },
		});
	});

	it.each(["kept", "reassigned", "deleted"])(
		"handles the keeper's answer when the source card is %s",
		async (state) => {
			const source = await add("Source", acme(privateDept, "Private title"));
			const keeper = await add("Keeper", acme());
			// Lead maps to the keeper's existing title. The answer still
			// describes the source's stored values, even under that new ID.
			const { id, cardId } = await ask(source, undefined, "Chair");
			const moved = await merge(source, keeper);
			expect(moved.reviewItemIds).toContain(id);
			const role = await roleOf(keeper);
			expect((await question(id)).payload_json).toContain("Private title");
			await resolveTitleHistory(ctx, id, "keep_all", actor);
			await undo(source);
			if (state === "reassigned") {
				await detach(cardId);
				await confirm(cardId, await add("Third"));
			}
			const before = await question(id);
			expect(before).toMatchObject({ person_id: keeper, status: "resolved" });
			await erase(source, state !== "kept");
			if (state === "deleted") {
				expect(await questions()).toEqual([]);
				return;
			}
			const kept = await question(id);
			expect(kept).toEqual({ ...before, payload_json: expect.any(String) });
			expect(reviewPayload(kept, "title_history")).toMatchObject({
				identityId: role,
				organization: EMPTY_BILINGUAL,
				department: { stored: EMPTY_BILINGUAL, card: bilingual("", "Printed") },
				notOnCard: [],
				otherCardsLatestDate: null,
			});
		},
	);

	it.each(["direct", "person undo", "role merge"])(
		"clears the stored side of a released comparison (%s)",
		async (path) => {
			const source =
				path === "role merge"
					? await add("Source", acme(), acme(privateDept, "Private title"))
					: await add("Source", acme(privateDept, "Private title"));
			if (path === "role merge") {
				const [first, second] = (await edit(source)).identities;
				expect.assert(first?.id && second?.id);
				await mergeIdentities(ctx, source, first.id, second.id, actor);
			}
			const roleId = await roleOf(source);
			await confirmCard(
				ctx,
				await card(),
				{
					draft: draft({}, [draftIdentity({ latin: "Acme" }, [], { identityId: roleId })]),
					personId: source,
					isSelf: false,
					baseUpdatedAt: null,
					relationship: relationship({ receivedDate: "2025-03-12" }),
					faceIds: [],
				},
				actor,
			);
			const { id, cardId } = await ask(source, undefined, "Printed title");
			if (path === "person undo") {
				await merge(source, await add("Keeper", acme()));
				await undo(source);
			}
			await detach(cardId);
			await confirm(cardId, await add("Third"));
			const before = await question(id);
			expect(before).toMatchObject({ status: "dismissed", person_id: null });
			for (const text of [privateDept, "Private title", "2025-03-12"])
				expect(before.payload_json).toContain(text);
			await erase(source, true);
			const kept = await question(id);
			expect(kept.resolution_json).toEqual(before.resolution_json);
			expect(JSON.stringify(kept)).not.toContain(roleId);
			expect(reviewPayload(kept, "title_history")).toMatchObject({
				identityId: "",
				organization: EMPTY_BILINGUAL,
				department: { stored: EMPTY_BILINGUAL, card: bilingual("", "Printed") },
				notOnCard: [],
				added: [{ id: "", title: bilingual("", "Printed title") }],
				otherCardsLatestDate: null,
			});
		},
	);

	it("clears a comparison released before its role was folded", async () => {
		const source = await add("Source", acme(privateDept), acme());
		const { id, cardId, role } = await ask(source);
		await detach(cardId);
		const target = (await edit(source)).identities[1]?.id;
		expect.assert(target);
		await mergeIdentities(ctx, source, target, role, actor);
		expect((await question(id)).payload_json).toContain(privateDept);
		await erase(source);
		const kept = await question(id);
		expect(kept.payload_json).not.toContain(privateDept);
		expect(kept.payload_json).toContain("Printed");
	});

	it("removes the source's own answered comparison even on a kept card", async () => {
		const source = await add("Source", acme(privateDept));
		const { id } = await ask(source);
		await resolveTitleHistory(ctx, id, "keep_all", actor);
		await erase(source);
		expect(await questions()).toEqual([]);
	});

	it("keeps a comparison refreshed on the keeper under the transferred ID", async () => {
		const source = await add("Source", acme(privateDept)),
			keeper = await add("Keeper", acme());
		const { id, cardId } = await ask(source);
		await merge(source, keeper);
		await detach(cardId);
		await changeRole(keeper, (role) => {
			role.department.latin = "Keeper department";
		});
		expect((await ask(keeper, cardId)).id).toBe(id);
		await resolveTitleHistory(ctx, id, "keep_all", actor);
		await undo(source);
		const before = await question(id);
		expect(before.payload_json).toContain("Keeper department");
		await erase(source);
		expect(await question(id)).toEqual(before);
	});

	it.each(["before", "during", "after"])(
		"preserves the keeper's department asked %s the merge window",
		async (time) => {
			const keeper = await add("Keeper", acme(time === "before" ? privateDept : ""));
			const source = await add("Source", acme(privateDept));
			const set = (value: string) =>
				changeRole(keeper, (role) => {
					role.department.latin = value;
				});
			if (time !== "before") {
				await merge(source, keeper);
				if (time === "after") await undo(source);
				await set(time === "after" ? privateDept : "Keeper department");
			}
			const { id } = await ask(keeper);
			await resolveTitleHistory(ctx, id, "keep_all", actor);
			const before = await question(id);
			if (time === "before") {
				await set("");
				await merge(source, keeper);
			}
			if (time !== "after") await undo(source);
			await erase(source);
			expect(await question(id)).toEqual(before);
		},
	);

	it("removes a formerly transferred title from a mixed keeper answer after the title is deleted", async () => {
		const source = await add("Source", acme("", "Private title")),
			keeper = await add("Keeper", acme());
		const move = await merge(source, keeper);
		const { id } = await ask(keeper, undefined, "Director");
		await resolveTitleHistory(ctx, id, "keep_all", actor);
		await undo(source);
		await changeRole(source, (role) => {
			role.titles = role.titles.filter((t) => t.id !== move.titles[0]?.id);
		});
		const before = reviewPayload(await question(id), "title_history");
		expect(before.notOnCard.map((t) => t.title.latin)).toContain("Private title");
		await erase(source);
		expect(reviewPayload(await question(id), "title_history")).toEqual({
			...before,
			notOnCard: before.notOnCard.filter((t) => t.title.latin === "Lead"),
		});
	});
});

describe("question versions in merge history", () => {
	const suggest = (
		personId: string,
		name: string,
		subjectKey = reviewSubject.tagSuggestion(personId),
	) =>
		openReviewItem(ctx.db, ctx.now().toISOString(), {
			kind: "tag_suggestion",
			personId,
			subjectKey,
			payload: { tags: [{ name, category: "custom" }] },
		});
	it("keeps a dismissed suggestion the keeper sent onward", async () => {
		const source = await add("Source"),
			keeper = await add("Keeper"),
			third = await add("Third");
		const id = await suggest(keeper, "Keeper suggestion");
		expect.assert(id);
		await merge(source, keeper);
		await merge(keeper, third);
		await dismiss(id);
		await undo(keeper);
		await undo(source);
		const before = await question(id);
		expect(before).toMatchObject({ person_id: third, status: "dismissed" });
		await erase(source);
		expect(await question(id)).toEqual(before);
	});

	it("keeps the keeper's refreshed tags on a transferred suggestion", async () => {
		const source = await add("Source"),
			keeper = await add("Keeper");
		const id = await suggest(source, "Private tag");
		expect.assert(id);
		await merge(source, keeper);
		// Refresh the exact moved subject, including its collision suffix.
		expect(await suggest(keeper, "Keeper tag", (await question(id)).subject_key)).toBe(id);
		await dismiss(id);
		await undo(source);
		const before = await question(id);
		expect(before.person_id).toBe(keeper);
		await erase(source);
		expect(await question(id)).toEqual(before);
	});

	it("keeps the onward snapshot of a match that only named the source as a candidate", async () => {
		const source = await add("Source"),
			keeper = await add("Keeper"),
			third = await add("Third");
		await insertFace(ctx, vec, { personId: source });
		const other = await add("Other");
		await insertFace(ctx, vec, { personId: other });
		const cardId = await card();
		const face = await insertFace(ctx, vec, { photoId: await insertPhoto(ctx, { cardId }) });
		await checkFaceStep(ctx, confirm(cardId, keeper));
		await checkFaceStep(ctx, suggestForFace(ctx.db, ctx.now().toISOString(), face));
		const first = await legacyFaceMerge(source, keeper);
		expect(first.reviewItemIds).toEqual([]);
		const onward = await legacyFaceMerge(keeper, third);
		expect(onward.reviewChanges).toHaveLength(1);
		await undo(keeper);
		await undo(source);
		await erase(source);
		expect(await questions()).toMatchObject([{ card_id: cardId, status: "open" }]);
		const change = onward.reviewChanges?.[0];
		expect.assert(change?.after && change.candidateMove);
		// Keep the unrelated match in both snapshots. Neither side needs a
		// path now that the only contribution which moved has been erased.
		const payload_json = JSON.stringify({
			faceId: face,
			candidates: [{ personId: other, similarity: 1 }],
		});
		expect((await record(onward.mergeId)).reviewChanges).toEqual([
			{
				before: { ...change.before, payload_json },
				after: { ...change.after, payload_json },
			},
		]);
	});

	it("erasing the contact whose question once displaced a pair leaves the reopened pair unchanged", async () => {
		const source = await add("Source"),
			keeper = await add("Keeper"),
			third = await add("Third"),
			other = await add("Other");
		const pair = (personId: string) =>
			openReviewItem(ctx.db, ctx.now().toISOString(), {
				kind: "duplicate_person",
				personId,
				subjectKey: reviewSubject.duplicatePair(personId, other),
				payload: {
					scope: "pair",
					personIds: [personId, other],
					reasons: ["email"],
					faceSimilarity: null,
				},
			});
		const replacement = await pair(source);
		const id = await pair(third);
		expect.assert(id && replacement);
		await merge(source, keeper);
		const later = await merge(third, keeper);
		expect(JSON.parse((await question(id)).resolution_json ?? "{}")).toEqual({
			replacementId: replacement,
			mergeId: later.mergeId,
		});
		await undo(source);
		const before = await question(id);
		expect(before).toMatchObject({
			status: "open",
			subject_key: reviewSubject.duplicatePair(keeper, other),
			resolution_json: null,
		});
		await erase(source);
		expect(await question(id)).toEqual(before);
		await undo(third);
		expect((await question(id)).status).toBe("open");
	});
});

describe("card links after erasure", () => {
	it("forgets kept drafts in onward card lists, links and cleared introductions", async () => {
		const source = await add("Source", acme()),
			keeper = await add("Keeper", acme()),
			third = await add("Third", acme());
		const id = await card();
		await confirm(id, source, [printed(await roleOf(source))], third);
		await merge(source, keeper);
		const onward = await merge(keeper, third);
		expect(onward.cardLinks).toMatchObject([{ cardId: id }]);
		expect(onward.clearedIntroductions).toEqual([{ cardId: id, introducerId: third }]);
		await undo(keeper);
		await undo(source);
		await erase(source);
		expect(await record(onward.mergeId)).toMatchObject({
			cardIds: [],
			cardLinks: [],
			clearedIntroductions: [],
		});
	});

	it("keeps only the reassigned card in the keeper's role merge", async () => {
		const source = await add("Source", acme()),
			keeper = await add(
				"Keeper",
				acme(),
				identity({ latin: "Acme" }, [{ latin: "Analyst" }], { department: bilingual("", "Other") }),
			);
		const role = await roleOf(source);
		const home = await card(),
			away = await card();
		for (const id of [home, away]) await confirm(id, source, [printed(role)]);
		await merge(source, keeper);
		const [first, second] = (await edit(keeper)).identities;
		expect.assert(first?.id && second?.id);
		const fold = await mergeIdentities(ctx, keeper, first.id, second.id, actor);
		expect.assert(fold.mergeId);
		const prior = await record(fold.mergeId, "person");
		expect(prior.after.cardIds).toEqual([home, away].sort());
		await undoMergeIdentities(ctx, keeper, second.id, actor, undefined, fold.mergeId);
		await undo(source);
		await detach(away);
		await confirm(away, await add("Third"));
		await erase(source);
		expect(await record(fold.mergeId, "person")).toMatchObject({
			kept: { cardIds: [away] },
			after: { cardIds: [away] },
		});
	});
});

function required<T>(value: T | null | undefined): T {
	if (value == null) throw new Error("Missing fixture");
	return value;
}
const logs = () => ctx.db.selectFrom("change_log").selectAll().orderBy("id").execute();
async function restore() {
	const path = resolve(runtime.dataDir, "round.zip");
	await writeInstallationBackup(ctx, createWriteStream(path));
	const fresh = await createTestRuntime();
	onTestFinished(() => fresh.dispose());
	ctx = fresh.ctx;
	await restoreBackup(ctx, path, { schemaVersion: schemaVersion(ctx.dialect) });
	await expectOpenFaceMatches(ctx);
}
const faceQ = async (faceId: string) => {
	await checkFaceStep(ctx, suggestForFace(ctx.db, ctx.now().toISOString(), faceId));
	return required(
		(await questions()).find((r) => r.subject_key === reviewSubject.faceMatch(faceId)),
	).id;
};
const candidates = async (id: string) =>
	JSON.parse((await getReviewRow(ctx.db, id)).payload_json).candidates as {
		personId: string;
		similarity: number;
	}[];
it("removes erased candidates from answered rows and third-party snapshots", async () => {
	const a = await add("Ana"),
		b = await add("Ben"),
		d = await add("Dan"),
		e = await add("Eva");
	for (const personId of [a, d]) await insertFace(ctx, vec, { personId });
	const f = await faceQ(await insertFace(ctx, vec));
	const g = await faceQ(await insertFace(ctx, vec));
	await merge(a, b);
	await merge(d, e);
	const { revision } = toReviewItem(await getReviewRow(ctx.db, f));
	await checkFaceStep(ctx, answerReviewItem(ctx, f, { action: "dismiss", revision }, "owner"));
	await erase(b);
	expect(JSON.stringify(await questions())).not.toContain(b);
	expect(JSON.stringify(await questions())).not.toContain(a);
	expect(JSON.stringify((await logs()).filter((r) => r.entity_id === d))).not.toMatch(
		new RegExp(`${a}|${b}`),
	);
	await undo(d);
	expect(await candidates(g)).toMatchObject([{ personId: d }]);
	expect((await getReviewRow(ctx.db, f)).status).toBe("dismissed");
});

const medium = embedding({ 1: 0.81, 2: 0.55 });
const weak = embedding({ 1: 0.6, 2: 0.8 });
const matchList = async (face: string) =>
	(await matchFace(ctx.db, face)).map(({ personId, similarity }) => ({ personId, similarity }));
const reject = async (id: string, face: string) => {
	const { revision } = toReviewItem(await getReviewRow(ctx.db, id));
	await checkFaceStep(ctx, answerReviewItem(ctx, id, { action: "reject_face", revision }, "owner"));
	return (
		await ctx.db
			.selectFrom("face_rejection")
			.select("person_id")
			.where("face_id", "=", face)
			.execute()
	)
		.map((r) => r.person_id)
		.sort();
};

it.each([true, false])(
	"erases the score first recorded during a merge from a pending row and an unrelated merge in a fresh backup (deleteCards %s)",
	async (deleteCards) => {
		const a = await add("Ana"),
			b = await add("Ben"),
			d = await add("Dan"),
			e = await add("Eva");
		await insertFace(ctx, medium, { personId: a });
		await insertFace(ctx, weak, { personId: d });
		await merge(a, b);
		const face = await insertFace(ctx, vec),
			id = await faceQ(face);
		const score = required((await candidates(id))[0]).similarity;
		expect((await candidates(id)).map((p) => p.personId)).toEqual([b, d]);
		const other = await merge(d, e);
		await undo(a);
		expect(await matchList(face)).toMatchObject([
			{ personId: a, similarity: score },
			{ personId: e },
		]);
		expect.soft(await candidates(id)).toEqual(await matchList(face));
		await erase(a, deleteCards);
		const snapshot = async () =>
			required(
				(await logs()).find((row) => row.group_id === other.mergeId && row.entity_type === "merge")
					?.after_json,
			);
		const data = async () => ({ row: await getReviewRow(ctx.db, id), history: await snapshot() });
		const before = await data();
		await restore();
		expect(await data()).toEqual(before);
		expect((await matchList(face)).map((p) => p.personId)).toEqual([e]);
		expect.soft(await candidates(id)).toEqual(await matchList(face));
		const change = JSON.parse(await snapshot()).reviewChanges[0];
		for (const version of [change.before, change.after])
			expect.soft(version.payload_json).not.toContain(String(score));
		await undo(d);
		expect.soft(await reject(id, face)).toEqual([d]);
	},
);

it.each([true, false])(
	"removes the higher score supplied solely by the erased source while keeping the dismissal (deleteCards %s)",
	async (deleteCards) => {
		const a = await add("Ana"),
			b = await add("Ben");
		await insertFace(ctx, medium, { personId: a });
		const survivingFace = await insertFace(ctx, weak, { personId: b });
		const face = await insertFace(ctx, vec),
			id = await faceQ(face);
		const [first, second] = await candidates(id);
		expect.assert(first && second);
		expect([first.personId, second.personId]).toEqual([a, b]);
		await merge(a, b);
		const shown = toReviewItem(await getReviewRow(ctx.db, id));
		expect(shown.payload.candidates).toEqual([{ personId: b, similarity: first.similarity }]);
		await checkFaceStep(
			ctx,
			answerReviewItem(ctx, id, { action: "dismiss", revision: shown.revision }, "owner"),
		);
		const closed = await getReviewRow(ctx.db, id);
		await checkFaceStep(ctx, suggestForFace(ctx.db, ctx.now().toISOString(), face));
		expect(await question(id)).toEqual(closed);
		await undo(a);
		await erase(a, deleteCards);
		expect(await matchList(face)).toEqual([second]);
		const kept = await getReviewRow(ctx.db, id);
		await restore();
		expect(await getReviewRow(ctx.db, id)).toEqual(kept);
		expect(kept).toMatchObject({
			status: "dismissed",
			resolution_json: closed.resolution_json,
			resolved_at: closed.resolved_at,
		});
		expect((await candidates(id)).map((p) => p.personId)).toEqual([b]);
		expect(kept.payload_json).not.toContain(String(first.similarity));
		expect(await candidates(id)).toEqual([second]);
		expect(JSON.parse(kept.payload_json).candidateSources).toEqual([
			{ ...second, evidenceFaceId: survivingFace },
		]);
	},
);

it("keeps an unrelated source and its undo when the erased contact supplied the best score in a forwarded snapshot", async () => {
	const a = await add("Ana"),
		b = await add("Ben"),
		d = await add("Dan"),
		e = await add("Eva");
	await insertFace(ctx, medium, { personId: a });
	await insertFace(ctx, weak, { personId: b });
	await insertFace(ctx, vec, { personId: d });
	const face = await insertFace(ctx, vec),
		id = await faceQ(face);
	const original = await candidates(id);
	const one = await legacyFaceMerge(a, b);
	const two = await legacyFaceMerge(b, e);
	const three = await legacyFaceMerge(d, e);
	await undo(b);
	await undo(a);
	await erase(a);
	const marker = (record: typeof one) => required(record.reviewChanges?.[0]?.candidateMove);
	const log = JSON.stringify(await logs());
	expect(log).not.toContain(marker(one));
	expect(log).not.toContain(String(required(original[1]).similarity));
	expect(log).toContain(marker(two));
	expect(log).toContain(marker(three));
	for (const surviving of [two, three]) {
		const stored = await record(surviving.mergeId);
		expect(stored.reviewChanges[0].candidateMove).toEqual(marker(surviving));
	}
	await undo(d);
	expect(await candidates(id)).toEqual(original.filter((p) => p.personId !== a));
});

it("retains the dismissal and removes the keeper without a recorded face of their own", async () => {
	const a = await add("Ana"),
		b = await add("Ben");
	await insertFace(ctx, medium, { personId: a });
	const id = await faceQ(await insertFace(ctx, vec));
	await merge(a, b);
	await checkFaceStep(ctx, dismiss(id));
	const closed = await question(id);
	await undo(a);
	await erase(a);
	const kept = await question(id);
	expect(kept).toEqual({
		...closed,
		payload_json: JSON.stringify({
			faceId: reviewPayload(closed, "face_match").faceId,
			candidates: [],
		}),
	});
	await restore();
	expect(await question(id)).toEqual(kept);
});

it("ranks the surviving recorded faces again and ignores a missing evidence photo", async () => {
	const a = await add("Ana"),
		b = await add("Ben"),
		d = await add("Dan");
	const photoId = await insertPhoto(ctx, { personId: a });
	const missing = await insertFace(ctx, vec, { personId: a, photoId });
	await insertFace(ctx, weak, { personId: b });
	await insertFace(ctx, medium, { personId: d });
	const id = await faceQ(await insertFace(ctx, vec));
	await merge(a, b);
	await checkFaceStep(ctx, dismiss(id));
	const before = await question(id);
	expect(before.payload_json).toContain(missing);
	await undo(a);
	await checkFaceStep(ctx, deletePersonPhoto(ctx, photoId, actor));
	await erase(a);
	const kept = await question(id);
	expect(kept.payload_json).not.toContain(missing);
	expect((await candidates(id)).map((c) => c.personId)).toEqual([d, b]);
	expect(kept.resolved_at).toEqual(before.resolved_at);
	expect(kept.resolution_json).toEqual(before.resolution_json);
});

it("keeps only strong evidence for the five offered people and promotes the next on deletion", async () => {
	const people = [];
	for (const name of ["Ana", "Ben", "Cam", "Dan", "Eva", "Fran"]) {
		const personId = await add(name);
		people.push(personId);
		await insertFace(ctx, vec, { personId });
	}
	const first = required(people[0]);
	const mild = await insertFace(ctx, embedding({ 1: 0.4, 2: 0.9 }), { personId: first });
	const id = await faceQ(await insertFace(ctx, vec));
	const row = await question(id);
	expect(row.payload_json).not.toContain(mild);
	expect(JSON.parse(row.payload_json).candidateSources).toEqual(
		people
			.slice(0, 5)
			.map((personId) => ({ personId, similarity: 1, evidenceFaceId: expect.any(String) })),
	);
	await erase(first);
	expect((await candidates(id)).map((c) => c.personId)).toEqual(people.slice(1));
});

it("withdraws the last match on contact deletion and asks again after a new confirmation", async () => {
	const personId = await add("Ana");
	await insertFace(ctx, vec, { personId });
	const id = await faceQ(await insertFace(ctx, vec));
	await erase(personId);
	expect(await question(id)).toMatchObject({
		status: "dismissed",
		resolution_json: JSON.stringify({ reason: "no_candidates" }),
	});
	expect(await candidates(id)).toEqual([]);
	const next = await add("Ben");
	await checkFaceStep(
		ctx,
		applyFaceDecision(ctx, await insertFace(ctx, vec), { action: "assign", personId: next }, actor),
	);
	expect((await question(id)).status).toBe("open");
});

it("withdraws and reopens a match across unassignment, reassignment, archive and photo removal", async () => {
	const personId = await add("Ana");
	const photoId = await insertPhoto(ctx, { personId });
	const ref = await insertFace(ctx, vec, { personId, photoId });
	const id = await faceQ(await insertFace(ctx, vec));
	await checkFaceStep(ctx, applyFaceDecision(ctx, ref, { action: "unassign" }, actor));
	expect((await question(id)).status).toBe("dismissed");
	await checkFaceStep(ctx, applyFaceDecision(ctx, ref, { action: "assign", personId }, actor));
	expect((await question(id)).status).toBe("open");
	await checkFaceStep(ctx, archivePerson(ctx, personId, actor));
	expect((await question(id)).status).toBe("dismissed");
	await checkFaceStep(ctx, restorePerson(ctx, personId, actor));
	expect((await question(id)).status).toBe("open");
	await checkFaceStep(ctx, deletePersonPhoto(ctx, photoId, actor));
	expect((await question(id)).status).toBe("dismissed");
});

it("stores equal evidence in one order after a confirmation is taken back and given again", async () => {
	const personId = await add("Ana");
	const first = await insertFace(ctx, vec, { personId });
	const second = await insertFace(ctx, vec, { personId });
	const id = await faceQ(await insertFace(ctx, vec));
	const asked = await question(id);
	const evidence = (row: typeof asked) =>
		(JSON.parse(row.payload_json).candidateSources as { evidenceFaceId: string }[]).map(
			(source) => source.evidenceFaceId,
		);
	expect(evidence(asked)).toEqual([first, second]);
	// Postgres reads an updated row after the rows that were stored later.
	await checkFaceStep(ctx, applyFaceDecision(ctx, first, { action: "unassign" }, actor));
	expect(evidence(await question(id))).toEqual([second]);
	await checkFaceStep(ctx, applyFaceDecision(ctx, first, { action: "assign", personId }, actor));
	// The same question again, so an answer from the screen loaded before still applies.
	expect(await question(id)).toEqual(asked);
	expect(toReviewItem(await question(id)).revision).toBe(toReviewItem(asked).revision);
});

it("skips a withdrawn question after its photo disappears", async () => {
	const personId = await add("Ana");
	const ref = await insertFace(ctx, vec, { personId });
	const photoId = await insertPhoto(ctx);
	const id = await faceQ(await insertFace(ctx, vec, { photoId }));
	await checkFaceStep(ctx, applyFaceDecision(ctx, ref, { action: "unassign" }, actor));
	expect((await question(id)).status).toBe("dismissed");
	await checkFaceStep(ctx, deletePersonPhoto(ctx, photoId, actor));
	await merge(personId, await add("Ben"));
	expect((await question(id)).status).toBe("dismissed");
});

it("withdraws a match when the owner removes its unmatched confirmation", async () => {
	const personId = await add("Ana");
	const photoId = await insertPhoto(ctx, { personId });
	const ref = await insertFace(ctx, vec, { personId, photoId, model: "older" });
	const face = await insertFace(ctx, vec, {
		model: "older",
		photoId: await insertPhoto(ctx, { facesModel: "older" }),
	});
	const id = await faceQ(face);
	await checkFaceStep(
		ctx,
		removeUnmatchedFace({ ...ctx, faces: new ScriptedFaceEngine() }, ref, actor),
	);
	expect((await question(id)).status).toBe("dismissed");
});

it("withdraws a match when deleting the card with the confirmed portrait", async () => {
	const a = await add("Ana");
	const id = await card();
	const faces = new ScriptedFaceEngine();
	faces.next({ vector: vec });
	const ref = required(
		(await detectCardImageFaces({ ...ctx, faces }, await frontCrop(ctx, id)))[0],
	);
	await checkFaceStep(ctx, applyFaceDecision(ctx, ref, { action: "assign", personId: a }, actor));
	const match = await faceQ(await insertFace(ctx, vec));
	await checkFaceStep(ctx, deleteCard(ctx, id, actor));
	expect((await question(match)).status).toBe("dismissed");
});

it("reranks a legacy dismissal whose refresh grouped both scores under the keeper", async () => {
	const a = await add("Ana"),
		b = await add("Ben"),
		d = await add("Dan");
	await insertFace(ctx, vec, { personId: a });
	await insertFace(ctx, medium, { personId: d });
	await insertFace(ctx, weak, { personId: b });
	const id = await faceQ(await insertFace(ctx, vec));
	const [, dan, ben] = await candidates(id);
	await legacyFaceMerge(a, b);
	// A pre-upgrade refresh flattened the two contributions to Ben together.
	const grouped = JSON.parse((await question(id)).payload_json);
	const [winner, other, second] = grouped.candidateSources;
	grouped.candidateSources = [winner, second, other];
	await ctx.db
		.updateTable("review_item")
		.set({ payload_json: JSON.stringify(grouped) })
		.where("id", "=", id)
		.execute();
	await expectOpenFaceMatches(ctx);
	await checkFaceStep(ctx, dismiss(id));
	await undo(a);
	await erase(a);
	expect(await candidates(id)).toEqual([dan, ben]);
	expect((await question(id)).status).toBe("dismissed");
});
