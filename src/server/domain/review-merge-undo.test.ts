import { createWriteStream } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from "vitest";
import { cardContact, draft, draftIdentity, relationship } from "../../../test/helpers/drafts.ts";
import { runDuplicateScan } from "../../../test/helpers/duplicate-scan.ts";
import {
	checkFaceStep,
	embedding,
	expectOpenFaceMatches,
	insertFace,
	insertPhoto,
} from "../../../test/helpers/faces.ts";
import { signedInApp } from "../../../test/helpers/http.ts";
import { renderTestCard } from "../../../test/helpers/images.ts";
import { contact, identity, person } from "../../../test/helpers/people.ts";
import { createTestRuntime, type TestRuntime } from "../../../test/helpers/runtime.ts";
import { Hold, readsTable, writesColumn } from "../../../test/helpers/staging.ts";
import type { IdentityEdit, PersonEdit } from "../../shared/edit.ts";
import { newId } from "../../shared/ids.ts";
import { reviewSubject as key } from "../../shared/review.ts";
import { type ReviewAnswer, reviewAnswerResultSchema } from "../../shared/review-answer.ts";
import { restoreBackup } from "../backup/index.ts";
import type { AppContext } from "../context.ts";
import { schemaVersion, writeInstallationBackup } from "./backup.ts";
import { createCard, getCardDetail, saveCardDraft, saveCardRelationship } from "./cards.ts";
import { currentMerge } from "./changelog.ts";
import { confirmCard, detachCard } from "./confirm.ts";
import { applyFaceDecision, assignFace, matchFace, suggestForFace } from "./faces.ts";
import { deletePerson } from "./lifecycle.ts";
import { currentPersonId, mergePeople, undoMergeIdentities, undoMergePeople } from "./merge.ts";
import { organizationTargets } from "./organizations.ts";
import { getPerson, savePerson } from "./people.ts";
import { snapshotPersonEdit } from "./people-read.ts";
import {
	closeReviewItems,
	getReviewRow,
	openReviewItem,
	reviewPayload,
	toReviewItem,
} from "./review.ts";
import { answerReviewItem } from "./review-actions.ts";

function required<T>(value: T | null | undefined): T {
	if (value == null) throw new Error("Missing review fixture");
	return value;
}
const actor = "owner";
const role = (latin: string, title = "Lead") =>
	identity({ latin }, [{ latin: title }], { department: { latin: `${latin} dept`, local: "" } });
const vec = embedding({ 1: 1 });
describe("Review across merge and undo", () => {
	let rt: TestRuntime, c: AppContext;
	beforeEach(async () => {
		rt = await createTestRuntime();
		c = rt.ctx;
	});
	afterEach(async () => {
		await rt.dispose();
	});
	const add = async (latin: string, extra: Partial<PersonEdit> = {}) =>
		(await savePerson(c, null, { edit: person({ latin }, extra), baseUpdatedAt: null }, actor)).id;
	const edit = async (id: string) => required(await snapshotPersonEdit(c.db, id));
	const get = (id: string) => getPerson(c.db, id);
	const merge = (a: string, b: string) => checkFaceStep(c, mergePeople(c, b, a, actor));
	const undo = (a: string) => checkFaceStep(c, undoMergePeople(c, a, actor));
	const card = async () => (await createCard(c, { front: await renderTestCard() })).id;
	const confirm = (
		id: string,
		p: string | null,
		d = draft({ latin: "Ted" }, []),
		intro: string | null = null,
		baseUpdatedAt: string | null = null,
	) =>
		confirmCard(
			c,
			id,
			{
				draft: d,
				personId: p,
				isSelf: false,
				baseUpdatedAt,
				faceIds: [],
				relationship: relationship({ introducerPersonId: intro }),
			},
			actor,
		);
	const reviews = () => c.db.selectFrom("review_item").selectAll().orderBy("id").execute();
	const pair = (a: string, b: string) =>
		openReviewItem(c.db, c.now().toISOString(), {
			kind: "duplicate_person",
			subjectKey: key.duplicatePair(a, b),
			personId: a,
			payload: { scope: "pair", personIds: [a, b], reasons: ["email"], faceSimilarity: null },
		});
	async function answer(id: string, value: ReviewAnswer) {
		const client = await signedInApp(rt);
		const response = await client.request(`/api/review/${id}/answer`, {
			method: "POST",
			body: JSON.stringify(value),
		});
		expect(response.status).toBe(200);
		return reviewAnswerResultSchema.parse(await response.json());
	}
	it("snapshot restores open questions, subjects and candidate-only references", async () => {
		const a = await add("A"),
			b = await add("B"),
			d = await add("C");
		await pair(a, b);
		await pair(d, a);
		const at = c.now().toISOString();
		const id = await card();
		await openReviewItem(c.db, at, {
			kind: "duplicate_person",
			subjectKey: key.duplicateCard(id),
			cardId: id,
			payload: {
				scope: "card",
				candidates: [a, b].map((personId) => ({
					personId,
					reasons: ["email"],
					faceSimilarity: null,
					score: 1,
				})),
			},
		});
		await openReviewItem(c.db, at, {
			kind: "tag_suggestion",
			subjectKey: key.tagSuggestion(a),
			personId: a,
			payload: { tags: [{ name: "event", category: "custom" }] },
		});
		const before = await reviews();
		const record = await merge(a, b);
		expect(record.reviewChanges).toHaveLength(4);
		expect((await reviews()).filter((r) => r.status === "open").map((r) => r.subject_key)).toEqual([
			key.duplicatePair(d, b),
			key.duplicateCard(id),
			`${key.tagSuggestion(b)}:${before.find((row) => row.kind === "tag_suggestion")?.id}`,
		]);
		expect(
			JSON.parse(required((await reviews()).find((r) => r.card_id === id)).payload_json).candidates,
		).toMatchObject([{ personId: b }]);
		await undo(a);
		expect(await reviews()).toEqual(before);
	});
	it.each(["Prior", "Base"])(
		"review targets current titles and faces over HTTP with keeper title %s",
		async (keeperTitle) => {
			const a = await add("A", { identities: [role("Shared", "Prior")] }),
				b = await add("B", { identities: [role("Shared", keeperTitle)] });
			const id = required((await edit(a)).identities[0]).id;
			await confirm(
				await card(),
				a,
				draft({ latin: "A" }, [
					draftIdentity({ latin: "Shared" }, [{ latin: "Next" }], { identityId: id }),
				]),
			);
			await insertFace(c, vec, { personId: a });
			const face = await insertFace(c, vec);
			await checkFaceStep(c, suggestForFace(c.db, c.now().toISOString(), face));
			const before = await reviews();
			const title = required(before.find((r) => r.kind === "title_history")),
				match = required(before.find((r) => r.kind === "face_match"));
			await merge(a, b);
			const target = required(
				(await get(b)).identities.find((r) => r.titles.some((t) => t.title.latin === "Prior")),
			);
			const prior = required(target.titles.find((t) => t.title.latin === "Prior"));
			const moved = await getReviewRow(c.db, title.id);
			expect(moved.subject_key).toBe(key.titleHistory(required(title.card_id), target.id));
			expect(JSON.parse(moved.payload_json)).toMatchObject({
				identityId: target.id,
				notOnCard: [{ id: prior.id }],
			});
			expect(
				JSON.parse((await getReviewRow(c.db, match.id)).payload_json).candidates,
			).toMatchObject([{ personId: b }]);
			await undo(a);
			expect((await reviews()).filter((r) => r.status === "open")).toEqual(before);
			await merge(a, b);
			const decision = await answer(title.id, {
				action: "title_history",
				decision: "card_is_newer",
			});
			expect(decision.item.status).toBe("resolved");
			await expectOpenFaceMatches(c);
			expect(
				(await get(b)).identities.flatMap((r) => r.titles).find((t) => t.id === prior.id)
					?.isCurrent,
			).toBe(false);
			const rejection = await checkFaceStep(c, answer(match.id, { action: "reject_face" }));
			expect(rejection.item.status).toBe("dismissed");
			expect(await c.db.selectFrom("face_rejection").selectAll().execute()).toMatchObject([
				{ face_id: face, person_id: b },
			]);
			await undo(a);
			expect((await getReviewRow(c.db, title.id)).status).toBe("resolved");
		},
	);
	it("scan after undo keeps deferment and respects different people", async () => {
		const mail = { contacts: [contact("email", "same@example.org")] };
		const a = await add("A", mail),
			b = await add("B", mail);
		await runDuplicateScan(c);
		const q = required((await reviews())[0]);
		expect(q.status).toBe("open");
		await c.db
			.updateTable("review_item")
			.set({ payload_json: JSON.stringify({ ...JSON.parse(q.payload_json), deferred: true }) })
			.where("id", "=", q.id)
			.execute();
		await answer(q.id, { action: "merge", keepPersonId: b });
		const closed = await getReviewRow(c.db, q.id);
		await undo(a);
		expect((await getReviewRow(c.db, q.id)).status).toBe("open");
		await runDuplicateScan(c);
		expect(JSON.parse((await getReviewRow(c.db, q.id)).payload_json).deferred).toBe(true);
		// Simulate a resolution left by a pre-upgrade undo.
		await c.db.updateTable("review_item").set(closed).where("id", "=", q.id).execute();
		expect(await runDuplicateScan(c)).toMatchObject({ opened: 1 });
		await answer(q.id, { action: "different" });
		await merge(a, b);
		await undo(a);
		await runDuplicateScan(c);
		expect((await getReviewRow(c.db, q.id)).status).toBe("dismissed");
		const d = await add("C", mail);
		await Promise.all([runDuplicateScan(c), merge(d, b)]);
		expect((await reviews()).filter((r) => r.status === "open" && r.person_id === d)).toEqual([]);
	});
	it("clears a self-introducer, logs the card and restores the link on undo", async () => {
		const a = await add("A"),
			b = await add("B"),
			id = await card();
		await confirm(id, a, undefined, b);
		await merge(a, b);
		const detail = await getCardDetail(c.db, id);
		const log = await c.db
			.selectFrom("change_log")
			.select("after_json")
			.where("entity_id", "=", a)
			.where("action", "=", "merge")
			.executeTakeFirstOrThrow();
		expect(JSON.parse(required(log.after_json)).clearedIntroductions).toEqual([
			{ cardId: id, introducerId: b },
		]);
		expect(detail.person?.id).toBe(b);
		expect(detail.introducer).toBeNull();
		await undo(a);
		expect((await getCardDetail(c.db, id)).introducer?.id).toBe(b);
	});
	it("leaves a later introducer removal in place on undo", async () => {
		const a = await add("A"),
			b = await add("B"),
			other = await add("Other"),
			id = await card();
		await confirm(id, a, undefined, b);
		await merge(a, b);
		await saveCardRelationship(c, id, relationship({ introducerPersonId: other }), actor);
		await saveCardRelationship(c, id, relationship(), actor);
		await undo(a);
		expect((await getCardDetail(c.db, id)).introducer).toBeNull();
	});
	it("does not reopen a merge resolution replaced by an owner answer", async () => {
		const a = await add("A"),
			b = await add("B"),
			id = required(await pair(a, b));
		await merge(a, b);
		// A restored database can contain a later answer for the same subject.
		await c.db
			.updateTable("review_item")
			.set({ status: "dismissed", resolution_json: JSON.stringify({ answer: "different" }) })
			.where("id", "=", id)
			.execute();
		await undo(a);
		expect((await getReviewRow(c.db, id)).status).toBe("dismissed");
	});
	it("keeps ambiguous roles intact until the owner combines them and restores the question on role undo", async () => {
		const a = await add("A", {
			identities: [
				identity(
					{ latin: "Acme" },
					[{ latin: "Engineer", local: "工程師" }, { latin: "Lab Lead" }],
					{
						department: { local: "", latin: "Laboratory" },
						contacts: [contact("phone", "0223456789", { extension: "23" })],
					},
				),
			],
		});
		const b = await add("B", {
			identities: [
				identity({ latin: "Acme" }, [{ latin: "Engineer" }], {
					department: { local: "", latin: "Sales" },
					contacts: [contact("phone", "0223456789")],
				}),
			],
		});
		const before = await edit(a);
		await merge(a, b);
		const mid = await get(b);
		expect(mid.identities).toHaveLength(2);
		const [sales, lab] = mid.identities;
		expect.assert(sales && lab);
		expect(lab).toMatchObject({
			department: { latin: "Laboratory" },
			titles: [{ title: { local: "工程師" } }, { title: { latin: "Lab Lead" } }],
			contacts: [{ extension: "23" }],
		});
		const q = required((await reviews())[0]);
		expect(q).toMatchObject({ kind: "duplicate_role", status: "open", person_id: b });
		const client = await signedInApp(rt);
		const response = await client.request(`/api/people/${b}/identities/${sales.id}/merge`, {
			method: "POST",
			body: JSON.stringify({ mergedId: lab.id, baseUpdatedAt: mid.updatedAt }),
		});
		expect(response.status).toBe(200);
		expect((await getReviewRow(c.db, q.id)).status).toBe("resolved");
		expect((await get(b)).identities).toMatchObject([
			{
				titles: [{ title: { local: "工程師" } }, { title: { latin: "Lab Lead" } }],
				contacts: [{ extension: "" }, { extension: "23" }],
			},
		]);
		await undoMergeIdentities(c, b, lab.id, actor);
		expect(await getReviewRow(c.db, q.id)).toEqual(q);
		await undo(a);
		expect(await edit(a)).toEqual(before);
		expect((await getReviewRow(c.db, q.id)).status).toBe("dismissed");
	});
	it("a stale pair returns the actual ids over HTTP and undo restores both mappings", async () => {
		const a = await add("Source"),
			b = await add("Keeper"),
			d = await add("Third");
		const id = required(await pair(a, d));
		await merge(a, b);
		const result = await answer(id, { action: "merge", keepPersonId: d });
		expect(result).toMatchObject({
			keptId: d,
			mergedId: b,
			item: { mergeId: expect.any(String), payload: { personIds: [b, d] } },
		});
		expect(await currentPersonId(c.db, a)).toBe(d);
		await undoMergePeople(c, b, actor, result.item.mergeId);
		expect(await getReviewRow(c.db, id)).toMatchObject({
			status: "open",
			subject_key: key.duplicatePair(b, d),
		});
		await undo(a);
		expect(await getReviewRow(c.db, id)).toMatchObject({
			status: "open",
			subject_key: key.duplicatePair(a, d),
		});
	});
	it("avoids a duplicate subject and keeps an existing different-people decision", async () => {
		const a = await add("A"),
			b = await add("B"),
			d = await add("C");
		const ac = required(await pair(a, d)),
			bc = required(await pair(b, d));
		await answer(bc, { action: "different" });
		await merge(a, b);
		expect((await reviews()).filter((r) => r.status === "open")).toEqual([]);
		await undo(a);
		expect((await getReviewRow(c.db, ac)).status).toBe("open");
		expect((await getReviewRow(c.db, bc)).status).toBe("dismissed");
	});
	it("asks about unequal periods even with the same department and title", async () => {
		const a = await add("A", { identities: [{ ...role("Acme"), startDate: "2020-01-01" }] });
		const b = await add("B", { identities: [{ ...role("Acme"), startDate: "2021-01-01" }] });
		await merge(a, b);
		expect((await get(b)).identities).toHaveLength(2);
		const q = required((await reviews())[0]);
		expect((await answer(q.id, { action: "dismiss" })).item.status).toBe("dismissed");
		expect((await get(b)).identities).toHaveLength(2);
	});
	it("undoing independent merges in either order restores one pair endpoint at a time", async () => {
		const a = await add("A"),
			b = await add("B"),
			d = await add("C"),
			e = await add("D");
		const id = required(await pair(a, d));
		const before = await getReviewRow(c.db, id);
		await merge(a, b);
		await merge(d, e);
		expect((await getReviewRow(c.db, id)).subject_key).toBe(key.duplicatePair(b, e));
		await undo(a);
		expect((await getReviewRow(c.db, id)).subject_key).toBe(key.duplicatePair(a, e));
		await undo(d);
		expect(await getReviewRow(c.db, id)).toEqual(before);
	});
	it("retires a later comparison when the first role moves back to its owner", async () => {
		const a = await add("A", { identities: [role("Acme", "Lead")] }),
			b = await add("B"),
			d = await add("C", { identities: [role("Acme", "CEO")] });
		await merge(a, b);
		await merge(d, b);
		expect(await reviews()).toMatchObject([{ kind: "duplicate_role", status: "open" }]);
		await undo(a);
		expect(await reviews()).toMatchObject([{ kind: "duplicate_role", status: "dismissed" }]);
	});
	it("preserves distinct extensions when matching roles combine automatically", async () => {
		const withExtension = (extension: string) => ({
			identities: [{ ...role("Acme"), contacts: [contact("phone", "0223456789", { extension })] }],
		});
		const a = await add("A", withExtension("23")),
			b = await add("B", withExtension(""));
		await merge(a, b);
		expect((await get(b)).identities).toMatchObject([
			{
				contacts: expect.arrayContaining([
					expect.objectContaining({ extension: "23" }),
					expect.objectContaining({ extension: "" }),
				]),
			},
		]);
		await undo(a);
		expect((await get(a)).identities[0]?.contacts[0]?.extension).toBe("23");
	});
	it("answers legacy title, face and pair references through consecutive merges", async () => {
		const a = await add("Source", { identities: [role("Acme", "Lead")] }),
			b = await add("Middle", { identities: [role("Acme", "Lead")] }),
			d = await add("Keeper", { identities: [role("Acme", "Lead")] }),
			e = await add("Other");
		const identityId = required((await get(a)).identities[0]?.id);
		await confirm(
			await card(),
			a,
			draft({ latin: "Source" }, [
				draftIdentity({ latin: "Acme" }, [{ latin: "Next" }], { identityId }),
			]),
		);
		await insertFace(c, vec, { personId: a });
		const face = await insertFace(c, vec);
		await checkFaceStep(c, suggestForFace(c.db, c.now().toISOString(), face));
		const pairId = required(await pair(a, e));
		await expectOpenFaceMatches(c);
		const original = await reviews();
		await merge(a, b);
		await merge(b, d);
		// Simulate records written before merges remapped the payload.
		for (const row of original)
			await c.db
				.updateTable("review_item")
				.set({ payload_json: row.payload_json, subject_key: row.subject_key })
				.where("id", "=", row.id)
				.execute();
		const title = required(original.find((row) => row.kind === "title_history"));
		expect(
			(await answer(title.id, { action: "title_history", decision: "card_is_newer" })).item.status,
		).toBe("resolved");
		expect(
			(await get(d)).identities[0]?.titles.find((t) => t.title.latin === "Lead")?.isCurrent,
		).toBe(false);
		await answer(required(original.find((row) => row.kind === "face_match")).id, {
			action: "reject_face",
		});
		await expectOpenFaceMatches(c);
		expect(await c.db.selectFrom("face_rejection").selectAll().execute()).toMatchObject([
			{ person_id: d },
		]);
		expect(await answer(pairId, { action: "merge", keepPersonId: a })).toMatchObject({
			keptId: d,
			mergedId: e,
			item: { status: "resolved", mergeId: expect.any(String) },
		});
	});
	it("follows 60 person and organization links and reports the ids in cycles", async () => {
		const end = await add("Kept", { identities: [role("Acme")] });
		const org = required((await get(end)).identities[0]?.organization?.id);
		const base = await c.db
			.selectFrom("person")
			.selectAll()
			.where("id", "=", end)
			.executeTakeFirstOrThrow();
		const company = await c.db
			.selectFrom("organization")
			.selectAll()
			.where("id", "=", org)
			.executeTakeFirstOrThrow();
		let p = end,
			o = org;
		for (let i = 0; i < 60; i++) {
			const next = newId(),
				other = newId();
			await c.db
				.insertInto("person")
				.values({ ...base, id: next, status: "merged", merged_into: p })
				.execute();
			await c.db
				.insertInto("organization")
				.values({ ...company, id: other, status: "merged", merged_into: o })
				.execute();
			p = next;
			o = other;
		}
		expect(await currentPersonId(c.db, p)).toBe(end);
		expect((await organizationTargets(c.db, [o])).get(o)?.id).toBe(org);
		await c.db
			.updateTable("person")
			.set({ status: "merged", merged_into: p })
			.where("id", "=", end)
			.execute();
		await c.db
			.updateTable("organization")
			.set({ status: "merged", merged_into: o })
			.where("id", "=", org)
			.execute();
		await expect(currentPersonId(c.db, p)).rejects.toMatchObject({
			code: "bad_request",
			message: expect.stringContaining(end),
		});
		await expect(organizationTargets(c.db, [o])).rejects.toMatchObject({
			code: "bad_request",
			message: expect.stringContaining(org),
		});
	});
	it("undo of an independent merge does not fail on a pair the owner already answered", async () => {
		const a = await add("Ann Example"),
			b = await add("Ben Example"),
			d = await add("Dee Example"),
			e = await add("Eve Example");
		// The owner already said Ann and Eve are different people.
		const ae = required(await pair(a, e));
		await answer(ae, { action: "different" });
		const ad = required(await pair(a, d));
		await merge(a, b); // Ann -> Ben: the Ann/Dee question becomes Ben/Dee
		const remaining = await merge(d, e); // Dee -> Eve: it becomes Ben/Eve
		// Undo the first merge while the second stays in effect.
		await expect(undo(a)).resolves.toMatchObject({ keptId: b });
		expect(await getReviewRow(c.db, ae)).toMatchObject({ status: "dismissed" });
		expect(JSON.parse(required((await getReviewRow(c.db, ae)).resolution_json))).toMatchObject({
			answer: "different",
		});
		// Dee is part of Eve now, and Ann vs Eve is already answered: no open question asks it again.
		const open = (await reviews()).filter((row) => row.status === "open");
		expect(open.map((row) => row.subject_key)).not.toContain(key.duplicatePair(a, e));
		const replaced = await getReviewRow(c.db, ad);
		expect(replaced.status).toBe("dismissed");
		expect(JSON.parse(required(replaced.resolution_json))).toEqual({
			replacementId: ae,
			mergeId: remaining.mergeId,
		});
		await undo(d);
		expect(await getReviewRow(c.db, ad)).toMatchObject({
			status: "open",
			person_id: a,
			subject_key: key.duplicatePair(a, d),
		});
		expect((await getReviewRow(c.db, ae)).status).toBe("dismissed");
	});

	it("over HTTP the owner can undo the first merge while an independent later merge stays", async () => {
		const a = await add("Ann Example"),
			b = await add("Ben Example"),
			d = await add("Dee Example"),
			e = await add("Eve Example");
		const ae = required(await pair(a, e));
		await answer(ae, { action: "different" });
		required(await pair(a, d));
		await merge(a, b);
		await merge(d, e);
		const client = await signedInApp(rt);
		const response = await client.request(`/api/people/${a}/unmerge`, { method: "POST" });
		expect(response.status).toBe(200);
		expect((await get(a)).id).toBe(a);
	});

	it("undoing two merges in the other order restores the original pair question", async () => {
		const a = await add("Ann Example"),
			b = await add("Ben Example"),
			d = await add("Cal Example");
		const id = required(await pair(a, d));
		const before = await getReviewRow(c.db, id);
		await merge(a, b); // Ann -> Ben: the question becomes Ben/Cal
		await merge(d, b); // Cal -> Ben: Ben/Cal collapses and closes as merged
		await undo(a); // Ann is separate again; Cal is still part of Ben
		await undo(d); // Cal is separate again
		expect(await getReviewRow(c.db, id)).toEqual(before);
	});

	it("undoing the first merge reopens the question while the later merge stays", async () => {
		const a = await add("Ann Example"),
			b = await add("Ben Example"),
			d = await add("Cal Example");
		const id = required(await pair(a, d));
		await merge(a, b);
		await merge(d, b);
		await undo(a);
		// Ann is no longer merged with anybody: a question about Ann and Cal (now Ben) is open again.
		const row = await getReviewRow(c.db, id);
		expect(row.status).toBe("open");
		expect(JSON.parse(row.payload_json).personIds.sort()).toEqual([a, b].sort());
	});

	it("answering the remapped question by merging, then undoing both merges, restores the original pair", async () => {
		const a = await add("Ann Example"),
			b = await add("Ben Example"),
			d = await add("Cal Example");
		const id = required(await pair(a, d));
		const before = await getReviewRow(c.db, id);
		await merge(a, b); // People page merge: Review now asks about Ben and Cal
		const result = await answer(id, { action: "merge", keepPersonId: b }); // Cal -> Ben
		expect(result).toMatchObject({ keptId: b, mergedId: d });
		await undo(a);
		await undo(d);
		const row = await getReviewRow(c.db, id);
		expect(row.status).toBe("open");
		expect(row.subject_key).toBe(before.subject_key);
		expect(JSON.parse(row.payload_json).personIds.sort()).toEqual([a, d].sort());
	});

	it("a repeated merge does not reopen a role question the owner answered with keep separate", async () => {
		const lab = identity({ latin: "Acme" }, [{ latin: "Lab Lead" }], {
			department: { local: "", latin: "Laboratory" },
		});
		const sales = identity({ latin: "Acme" }, [{ latin: "Sales Lead" }], {
			department: { local: "", latin: "Sales" },
		});
		const a = await add("Ann Example", { identities: [lab] }),
			b = await add("Ben Example", { identities: [sales] });
		await merge(a, b);
		const q = required((await reviews()).find((row) => row.kind === "duplicate_role"));
		expect(q.status).toBe("open");
		await answer(q.id, { action: "dismiss" });
		await undo(a);
		await merge(a, b);
		expect((await getReviewRow(c.db, q.id)).status).toBe("dismissed");
	});

	it("a personal phone extension does not stay hidden on the absorbed record", async () => {
		const a = await add("Ann Example", {
			contacts: [contact("phone", "0223456789", { extension: "23" })],
		});
		const b = await add("Ben Example", { contacts: [contact("phone", "0223456789")] });
		await merge(a, b);
		const kept = await get(b);
		expect(kept.contacts.map((row) => row.extension)).toContain("23");
	});

	it("a personal address translation does not stay hidden on the absorbed record", async () => {
		const a = await add("Ann Example", {
			contacts: [
				contact("address", "台北市信義路一段1號", { valueLatin: "No. 1, Sec. 1, Xinyi Rd." }),
			],
		});
		const b = await add("Ben Example", { contacts: [contact("address", "台北市信義路一段1號")] });
		await merge(a, b);
		const kept = await get(b);
		expect(kept.contacts.map((row) => row.valueLatin)).toContain("No. 1, Sec. 1, Xinyi Rd.");
	});

	it("a personal detail that adds nothing to the keeper's stays hidden", async () => {
		const a = await add("Ann Example", {
			contacts: [contact("phone", "0223456789"), contact("address", "台北市信義路一段1號")],
		});
		const b = await add("Ben Example", {
			contacts: [
				contact("phone", "0223456789", { extension: "23", label: "Office" }),
				contact("address", "台北市信義路一段1號", { valueLatin: "No. 1, Sec. 1, Xinyi Rd." }),
			],
		});
		await merge(a, b);
		expect((await get(b)).contacts).toMatchObject([
			{ kind: "phone", extension: "23", label: "Office" },
			{ kind: "address", valueLatin: "No. 1, Sec. 1, Xinyi Rd." },
		]);
		expect((await get(b)).contacts).toHaveLength(2);
	});

	it("a combined role hides an address that only repeats the kept role's translation", async () => {
		const role = (address: { value: string; valueLatin: string }) =>
			identity({ latin: "Acme" }, [{ latin: "Engineer" }], {
				department: { local: "", latin: "Sales" },
				contacts: [contact("address", address.value, { valueLatin: address.valueLatin })],
			});
		const a = await add("Ann Example", {
			identities: [role({ value: "", valueLatin: "No. 1, Sec. 1, Xinyi Rd." })],
		});
		const b = await add("Ben Example", {
			identities: [role({ value: "台北市信義路一段1號", valueLatin: "No. 1, Sec. 1, Xinyi Rd." })],
		});
		await merge(a, b);
		const kept = await get(b);
		expect(kept.identities).toHaveLength(1);
		expect(kept.identities.flatMap((r) => r.contacts)).toMatchObject([
			{ value: "台北市信義路一段1號", valueLatin: "No. 1, Sec. 1, Xinyi Rd." },
		]);
	});

	it("a combined role keeps the local-script address that only the absorbed role had", async () => {
		const role = (address: { value: string; valueLatin: string }) =>
			identity({ latin: "Acme" }, [{ latin: "Engineer" }], {
				department: { local: "", latin: "Sales" },
				contacts: [contact("address", address.value, { valueLatin: address.valueLatin })],
			});
		const a = await add("Ann Example", {
			identities: [role({ value: "台北市信義路一段1號", valueLatin: "No. 1, Sec. 1, Xinyi Rd." })],
		});
		const b = await add("Ben Example", {
			identities: [role({ value: "", valueLatin: "No. 1, Sec. 1, Xinyi Rd." })],
		});
		await merge(a, b);
		const kept = await get(b);
		expect(kept.identities).toHaveLength(1);
		expect(kept.identities.flatMap((r) => r.contacts).map((row) => row.value)).toContain(
			"台北市信義路一段1號",
		);
	});

	it("merging the introducer into the holder clears and restores the kept card's link", async () => {
		const a = await add("Ann"),
			b = await add("Ben"),
			id = await card();
		await confirm(id, b, undefined, a);
		const record = await merge(a, b);
		expect((await getCardDetail(c.db, id)).introducer).toBeNull();
		const log = await c.db
			.selectFrom("change_log")
			.select("after_json")
			.where("entity_type", "=", "person")
			.where("entity_id", "=", b)
			.where("action", "=", "merge")
			.where("group_id", "=", record.mergeId)
			.executeTakeFirstOrThrow();
		expect(JSON.parse(required(log.after_json)).clearedIntroductions).toEqual([
			{ cardId: id, introducerId: a },
		]);
		await undo(a);
		expect((await getCardDetail(c.db, id)).introducer?.id).toBe(a);
	});

	it("undo preserves the introducer chosen when reconfirming a kept card", async () => {
		const a = await add("Ann"),
			b = await add("Ben"),
			other = await add("Other"),
			id = await card();
		await confirm(id, b, undefined, a);
		await merge(a, b);
		await detachCard(c, id, { removeAdded: false }, actor);
		await confirm(id, b, undefined, other);
		await undo(a);
		expect((await getCardDetail(c.db, id)).introducer?.id).toBe(other);
	});

	it("reopens a replaced pair when its other endpoint returns, in either undo order", async () => {
		const a = await add("Ann"),
			b = await add("Ben"),
			d = await add("Dee"),
			e = await add("Eve");
		const id = required(await pair(a, d));
		const original = await getReviewRow(c.db, id);
		const existing = required(await pair(b, e));
		await answer(existing, { action: "different" });
		for (const first of [a, d]) {
			await merge(a, b);
			await merge(d, e);
			expect((await getReviewRow(c.db, id)).status).toBe("dismissed");
			await undo(first);
			expect(await getReviewRow(c.db, id)).toMatchObject({
				status: "open",
				subject_key: first === a ? key.duplicatePair(a, e) : key.duplicatePair(b, d),
			});
			await undo(first === a ? d : a);
			expect(await getReviewRow(c.db, id)).toEqual(original);
			expect((await getReviewRow(c.db, existing)).status).toBe("dismissed");
		}
	});

	it("undo follows a pair through two later moves of the other contact", async () => {
		const a = await add("Ann"),
			b = await add("Ben"),
			d = await add("Dee"),
			e = await add("Eve");
		const id = required(await pair(a, d));
		const original = await getReviewRow(c.db, id);
		await merge(a, b);
		await merge(d, e);
		await merge(e, b);
		await undo(a);
		expect(await getReviewRow(c.db, id)).toMatchObject({
			status: "open",
			subject_key: key.duplicatePair(a, b),
		});
		await undo(e);
		expect(await getReviewRow(c.db, id)).toMatchObject({
			status: "open",
			subject_key: key.duplicatePair(a, e),
		});
		await undo(d);
		expect(await getReviewRow(c.db, id)).toEqual(original);
	});

	it("a collision after several moves reopens on undo of the last move", async () => {
		const a = await add("Ann"),
			b = await add("Ben"),
			d = await add("Dee"),
			e = await add("Eve"),
			f = await add("Fran");
		const existing = required(await pair(a, f));
		await answer(existing, { action: "different" });
		const id = required(await pair(a, d));
		await merge(a, b);
		await merge(d, e);
		const last = await merge(e, f);
		await undo(a);
		const closed = await getReviewRow(c.db, id);
		expect(JSON.parse(required(closed.resolution_json))).toEqual({
			replacementId: existing,
			mergeId: last.mergeId,
		});
		await undo(e);
		expect(await getReviewRow(c.db, id)).toMatchObject({
			status: "open",
			subject_key: key.duplicatePair(a, e),
		});
		await undo(d);
		expect(await getReviewRow(c.db, id)).toMatchObject({
			status: "open",
			subject_key: key.duplicatePair(a, d),
		});
	});

	it("merging again asks about a role comparison retired by undo", async () => {
		const a = await add("Ann", { identities: [role("Acme", "Lead")] }),
			b = await add("Ben", { identities: [role("Acme", "Engineer")] });
		await merge(a, b);
		const id = required((await reviews())[0]).id;
		await undo(a);
		expect((await getReviewRow(c.db, id)).status).toBe("dismissed");
		await merge(a, b);
		expect((await getReviewRow(c.db, id)).status).toBe("open");
	});

	const engineer = (extra: Partial<IdentityEdit> = {}) =>
		identity({ latin: "Acme" }, [{ latin: "Engineer" }], extra);
	const pastTitle = { id: null, title: { latin: "Engineer", local: "" }, isCurrent: false };

	it("combining roles keeps a past version of the keeper's current title", async () => {
		const incoming = engineer();
		incoming.titles.push(pastTitle);
		const a = await add("Ann", { identities: [incoming] }),
			b = await add("Ben", { identities: [engineer()] });
		await merge(a, b);
		expect((await get(b)).identities).toMatchObject([
			{ titles: [{ isCurrent: true }, { isCurrent: false }] },
		]);
	});

	it("combining roles keeps the incoming title translation", async () => {
		const local = { local: "工程師" };
		const job = (translated: boolean) =>
			identity({ latin: "Acme" }, translated ? [local, { ...local, latin: "Engineer" }] : [local]);
		const a = await add("Ann", { identities: [job(true)] }),
			b = await add("Ben", { identities: [job(false)] });
		await merge(a, b);
		expect((await get(b)).identities).toMatchObject([
			{ titles: [{ title: { latin: "" } }, { title: { latin: "Engineer" } }] },
		]);
	});

	it.each([
		["label", { label: "Office" }, { label: "Branch" }],
		["Latin address", { valueLatin: "1 Xinyi Rd." }, { valueLatin: "No. 1, Xinyi Rd." }],
	] as const)("combined roles keep contacts differing only in %s", async (_, left, right) => {
		const withAddress = (extra: Partial<ReturnType<typeof contact>>) => ({
			identities: [engineer({ contacts: [contact("address", "信義路1號", extra)] })],
		});
		const a = await add("Ann", withAddress(left)),
			b = await add("Ben", withAddress(right));
		await merge(a, b);
		expect((await get(b)).identities).toMatchObject([
			{
				contacts: expect.arrayContaining([
					expect.objectContaining(left),
					expect.objectContaining(right),
				]),
			},
		]);
	});

	const sales = engineer({ department: { latin: "Sales", local: "" } });
	it.each([
		["a current and a past role", [engineer()], [engineer({ isCurrent: false })]],
		[
			"departments that disagree",
			[sales],
			[engineer({ department: { latin: "Support", local: "" } })],
		],
		[
			"departments without a shared script",
			[sales],
			[engineer({ department: { latin: "", local: "業務" } })],
		],
		["titles differing in current status", [engineer()], [engineer({ titles: [pastTitle] })]],
		["two matching kept roles", [engineer(), engineer()], [engineer()]],
		["two matching incoming roles", [engineer()], [engineer(), engineer()]],
	] as const)("asks before combining %s", async (_, kept, incoming) => {
		const a = await add("Ann", { identities: [...incoming] }),
			b = await add("Ben", { identities: [...kept] });
		await merge(a, b);
		expect((await get(b)).identities).toHaveLength(incoming.length + kept.length);
		expect(
			(await reviews()).filter((q) => q.kind === "duplicate_role" && q.status === "open"),
		).toHaveLength(incoming.length * kept.length);
	});

	it("refuses a merge when a scan refreshed the evidence after the question was read", async () => {
		const phone = { contacts: [contact("mobile", "0912345678")] };
		const a = await add("Ann", phone),
			b = await add("Ben", phone);
		const id = required(await pair(a, b));
		const question = await getReviewRow(c.db, id);
		await runDuplicateScan(c);
		expect((await getReviewRow(c.db, id)).payload_json).not.toBe(question.payload_json);
		await expect(mergePeople(c, b, a, actor, question)).rejects.toMatchObject({
			code: "conflict",
			message: "These contacts changed. Reload before merging.",
		});
	});

	it("refuses a merge when the pair resolves to different contacts", async () => {
		const a = await add("Ann"),
			b = await add("Ben"),
			d = await add("Dee");
		const question = await getReviewRow(c.db, required(await pair(a, b)));
		await expect(mergePeople(c, b, d, actor, question)).rejects.toMatchObject({
			code: "conflict",
			message: "These contacts changed. Reload before merging.",
		});
	});

	it("undo leaves a moved pair and its owner answer on the contacts actually compared", async () => {
		const a = await add("Ann"),
			b = await add("Ben"),
			d = await add("Dee");
		const id = required(await pair(a, d));
		await merge(a, b);
		await answer(id, { action: "different" });
		const closed = await getReviewRow(c.db, id);
		await undo(a);
		expect(await getReviewRow(c.db, id)).toEqual(closed);
	});

	it("a scan leaves a resolved pair closed without a merge resolution", async () => {
		const mail = { contacts: [contact("email", "same@example.org")] };
		const a = await add("Ann", mail),
			b = await add("Ben", mail);
		const id = required(await pair(a, b));
		await closeReviewItems(c.db, c.now().toISOString(), { ids: [id] }, "resolved", { by: actor });
		expect(await runDuplicateScan(c)).toMatchObject({ opened: 0 });
		expect((await getReviewRow(c.db, id)).status).toBe("resolved");
	});

	it("a legacy pair closes with the actual merge ids and returns on undo", async () => {
		const a = await add("Ann"),
			b = await add("Ben"),
			d = await add("Dee"),
			e = await add("Eve");
		await merge(a, b);
		await merge(d, e);
		// A pre-upgrade row names neither current person, even in person_id.
		const id = required(await pair(a, d));
		const before = await getReviewRow(c.db, id);
		const result = await answer(id, { action: "merge", keepPersonId: a });
		expect(result).toMatchObject({
			keptId: b,
			mergedId: e,
			item: { status: "resolved", mergeId: expect.any(String) },
		});
		expect(JSON.parse(required((await getReviewRow(c.db, id)).resolution_json))).toMatchObject({
			mergeId: result.item.mergeId,
		});
		await undoMergePeople(c, e, actor, result.item.mergeId);
		expect(await getReviewRow(c.db, id)).toEqual({
			...before,
			person_id: b,
			subject_key: key.duplicatePair(b, e),
			payload_json: JSON.stringify({ ...JSON.parse(before.payload_json), personIds: [b, e] }),
		});
	});

	it("a pair closed again by a later merge reopens on the remaining contacts when the other merge is undone", async () => {
		const a = await add("Ann"),
			b = await add("Ben"),
			d = await add("Dee");
		const id = required(await pair(a, d));
		await merge(a, b);
		await merge(d, b);
		await undo(a);
		await merge(a, b);
		const closed = await getReviewRow(c.db, id);
		expect(closed.status).toBe("resolved");
		await undo(d);
		expect(await getReviewRow(c.db, id)).toMatchObject({
			status: "open",
			subject_key: key.duplicatePair(b, d),
			person_id: b,
			resolution_json: null,
		});
	});

	async function faceQuestion(...people: string[]) {
		for (const personId of people) await insertFace(c, vec, { personId });
		return askFace(await insertFace(c, vec));
	}

	async function askFace(faceId: string) {
		const refresh = () => checkFaceStep(c, suggestForFace(c.db, c.now().toISOString(), faceId));
		await refresh();
		const { id } = required((await reviews()).find((r) => r.subject_key === key.faceMatch(faceId)));
		const candidates = async () =>
			reviewPayload(await getReviewRow(c.db, id), "face_match").candidates;
		return { id, faceId, refresh, candidates };
	}

	it("returns an unchanged face match on a card detached during the merge", async () => {
		const a = await add("Ana"),
			b = await add("Ben"),
			cardId = await card();
		await insertFace(c, vec, { personId: a });
		const photoId = await insertPhoto(c, { cardId });
		const faceId = await insertFace(c, vec, { photoId });
		await checkFaceStep(
			c,
			confirm(cardId, a, draft({ latin: "Ana" }, []), null, (await get(a)).updatedAt),
		);
		const { id, candidates } = await askFace(faceId);
		expect(await candidates()).toEqual([{ personId: a, similarity: 1 }]);
		await merge(a, b);
		expect(await candidates()).toEqual([{ personId: b, similarity: 1 }]);
		await checkFaceStep(c, detachCard(c, cardId, { removeAdded: false }, actor));
		const stale = toReviewItem(await getReviewRow(c.db, id));
		expect(await undo(a)).toMatchObject({ skippedCardLinks: true });
		expect(
			await c.db
				.selectFrom("card")
				.select(["status", "person_id"])
				.where("id", "=", cardId)
				.executeTakeFirst(),
		).toEqual({ status: "draft", person_id: null });
		const current = toReviewItem(await getReviewRow(c.db, id));
		expect(current.status).toBe("open");
		expect.soft(current.payload.candidates).toEqual([{ personId: a, similarity: 1 }]);
		await expect
			.soft(answerReviewItem(c, id, { action: "reject_face", revision: stale.revision }, actor))
			.rejects.toMatchObject({ details: { reason: "review_changed" } });
		await expectOpenFaceMatches(c);
		await checkFaceStep(
			c,
			answerReviewItem(c, id, { action: "reject_face", revision: current.revision }, actor),
		);
		expect(
			await c.db
				.selectFrom("face_rejection")
				.select("person_id")
				.where("face_id", "=", faceId)
				.execute(),
		).toEqual([{ person_id: a }]);
	});

	it("drops move paths on assignment and leaves an already assigned face alone on undo", async () => {
		const a = await add("Ana"),
			b = await add("Ben"),
			d = await add("Dan");
		const { id, faceId } = await faceQuestion(a);
		await merge(a, b);
		const moved = await getReviewRow(c.db, id);
		await checkFaceStep(c, assignFace(c.db, c.now().toISOString(), faceId, d, { actor }));
		const resolved = await getReviewRow(c.db, id);
		expect(resolved.status).toBe("resolved");
		expect(resolved.payload_json).toEqual(moved.payload_json);
		expect(resolved.payload_json).not.toContain("moves");
		// A restored installation can contain a stale open question for an assigned face.
		await c.db.updateTable("review_item").set(moved).where("id", "=", id).execute();
		// This deliberately inconsistent fixture has no unassigned subject to match.
		await undoMergePeople(c, a, actor);
		expect(await getReviewRow(c.db, id)).toEqual(moved);
		expect(
			await c.db.selectFrom("face").select("person_id").where("id", "=", faceId).executeTakeFirst(),
		).toEqual({ person_id: d });
	});

	it.each([0.9, 0.8])(
		"restores interleaved face ranks after an unrelated new match (middle weight %s)",
		async (weight) => {
			const a = await add("Ana"),
				d = await add("Dan"),
				b = await add("Ben"),
				e = await add("Eva");
			const tied = embedding({ 1: 0.8, 2: 0.6 });
			await insertFace(c, tied, { personId: b });
			await insertFace(c, weight === 0.8 ? tied : embedding({ 1: weight, 2: 0.43 }), {
				personId: d,
			});
			const { id, candidates, refresh } = await faceQuestion(a);
			const original = await candidates();
			expect(original.map((p) => p.personId)).toEqual([a, d, b]);
			await merge(a, b);
			await checkFaceStep(
				c,
				assignFace(c.db, at(), await insertFace(c, embedding({ 1: 0.6, 2: 0.8 })), e, { actor }),
			);
			await refresh();
			const refreshed = await candidates();
			expect(refreshed.map((p) => p.personId)).toEqual([b, d, e]);
			expect
				.soft(JSON.parse((await getReviewRow(c.db, id)).payload_json).candidateSources)
				.toMatchObject([{ personId: b, similarity: 1 }, original[1], original[2], refreshed[2]]);
			await undo(a);
			expect(await candidates()).toEqual([...original, refreshed[2]]);
		},
	);

	it("breaks a tie with a new face match using the restored person's ID", async () => {
		const b = await add("Ben"),
			e = await add("Eva"),
			a = await add("Ana");
		await insertFace(c, embedding({ 1: 0.8, 2: 0.6 }), { personId: b });
		const { candidates, refresh } = await faceQuestion(a);
		await merge(a, b);
		await checkFaceStep(c, assignFace(c.db, at(), await insertFace(c, vec), e, { actor }));
		await refresh();
		expect(await candidates()).toEqual([
			{ personId: b, similarity: 1 },
			{ personId: e, similarity: 1 },
		]);
		await undo(a);
		expect((await candidates()).map((p) => p.personId)).toEqual([e, a, b]);
	});

	it.each(["merge", "reverse"])(
		"rejects only the original face candidates after independent undos in %s order",
		async (order) => {
			const a = await add("Ana"),
				b = await add("Ben"),
				cal = await add("Cal"),
				d = await add("Dee");
			const { id, faceId, candidates } = await faceQuestion(a, cal);
			const offered = async () => (await candidates()).map((p) => p.personId).sort();
			expect(await offered()).toEqual([a, cal]);
			await merge(a, b);
			await merge(cal, d);
			expect(await offered()).toEqual([b, d]);
			const first = order === "merge";
			await undo(first ? a : cal);
			expect.soft(await offered()).toEqual(first ? [a, d] : [b, cal]);
			await undo(first ? cal : a);
			expect.soft(await offered()).toEqual([a, cal]);
			await checkFaceStep(c, answerReviewItem(c, id, { action: "reject_face" }, actor));
			const rejected = await c.db
				.selectFrom("face_rejection")
				.select("person_id")
				.where("face_id", "=", faceId)
				.orderBy("person_id")
				.execute();
			expect(rejected.map((r) => r.person_id)).toEqual([a, cal]);
		},
	);

	it("returns each face match from independent snapshots saved before candidate tracking", async () => {
		const a = await add("Ana"),
			b = await add("Ben"),
			cal = await add("Cal"),
			d = await add("Dee");
		const { id, candidates } = await faceQuestion(a, cal);
		for (const [source, keeper] of [
			[a, b],
			[cal, d],
		] as const) {
			await merge(source, keeper);
			const entry = required(await currentMerge(c.db, source, "merge"));
			const record = JSON.parse(required(entry.after_json));
			delete record.reviewChanges[0].candidateMove;
			const after = record.reviewChanges[0].after;
			const payload = JSON.parse(after.payload_json);
			delete payload.candidateSources;
			after.payload_json = JSON.stringify(payload);
			await c.db.updateTable("review_item").set(after).where("id", "=", id).execute();
			await c.db
				.updateTable("change_log")
				.set({ after_json: JSON.stringify(record) })
				.where("id", "=", entry.id)
				.execute();
		}
		await undo(a);
		expect.soft(await candidates()).toMatchObject([{ personId: a }, { personId: d }]);
		await undo(cal);
		expect(await candidates()).toMatchObject([{ personId: a }, { personId: cal }]);
	});

	it("returns both face matches that a merge saved before candidate tracking folded into one", async () => {
		const a = await add("Ana"),
			b = await add("Ben");
		const { id, candidates } = await faceQuestion(a, b);
		const original = await candidates();
		expect(original.map((p) => p.personId).sort()).toEqual([a, b].sort());
		await merge(a, b);
		const entry = required(await currentMerge(c.db, a, "merge"));
		const record = JSON.parse(required(entry.after_json));
		delete record.reviewChanges[0].candidateMove;
		const after = record.reviewChanges[0].after;
		const payload = JSON.parse(after.payload_json);
		delete payload.candidateSources;
		after.payload_json = JSON.stringify(payload);
		await c.db.updateTable("review_item").set(after).where("id", "=", id).execute();
		await c.db
			.updateTable("change_log")
			.set({ after_json: JSON.stringify(record) })
			.where("id", "=", entry.id)
			.execute();
		expect.soft(await candidates()).toMatchObject([{ personId: b }]);
		await undo(a);
		expect(await candidates()).toEqual(original);
	});

	it("splits face candidates that shared a keeper without losing their scores or rank", async () => {
		const a = await add("Ana"),
			b = await add("Ben"),
			cal = await add("Cal");
		await insertFace(c, embedding({ 1: 0.8, 2: 0.6 }), { personId: cal });
		const { id, candidates } = await faceQuestion(a);
		const original = await candidates();
		await merge(a, b);
		await merge(cal, b);
		const later = await add("Dee");
		await merge(b, later);
		await undo(b);
		expect(toReviewItem(await getReviewRow(c.db, id)).payload).toEqual({
			faceId: expect.any(String),
			candidates: [{ personId: b, similarity: 1 }],
		});
		await undo(a);
		expect(await candidates()).toEqual([original[0], { ...original[1], personId: b }]);
		await undo(cal);
		expect(await candidates()).toEqual(original);
	});

	it("keeps new face evidence while returning an unchanged candidate after a refresh", async () => {
		const a = await add("Ana"),
			b = await add("Ben"),
			cal = await add("Cal");
		const { candidates, refresh } = await faceQuestion(a);
		await merge(a, b);
		await checkFaceStep(
			c,
			assignFace(c.db, at(), await insertFace(c, embedding({ 1: 0.8, 2: 0.6 })), cal, { actor }),
		);
		await refresh();
		const refreshed = await candidates();
		expect(refreshed).toMatchObject([{ personId: b }, { personId: cal }]);
		await undo(a);
		expect(await candidates()).toEqual([{ personId: a, similarity: 1 }, refreshed[1]]);
	});

	it("keeps a face answer given after a merge through undo and deletion", async () => {
		const a = await add("Ana"),
			b = await add("Ben");
		const { id, candidates } = await faceQuestion(a);
		await merge(a, b);
		await undo(a);
		expect(await candidates()).toMatchObject([{ personId: a }]);
		const { mergeId } = await merge(a, b);
		await checkFaceStep(c, answerReviewItem(c, id, { action: "assign_face", personId: b }, actor));
		const answered = await getReviewRow(c.db, id);
		expect(answered.status).toBe("resolved");
		await undo(a);
		expect(await getReviewRow(c.db, id)).toEqual(answered);
		await checkFaceStep(c, deletePerson(c, a, { deleteCards: true }, actor));
		const retained = await getReviewRow(c.db, id);
		expect(retained).toEqual({
			...answered,
			payload_json: JSON.stringify({
				faceId: reviewPayload(answered, "face_match").faceId,
				candidates: [],
			}),
		});
		expect(retained.payload_json).not.toContain(mergeId);
	});

	it.each(["merge", "reverse"])(
		"restores draft card candidates after independent undos in %s order",
		async (order) => {
			const email = "shared@example.org";
			const mail = { contacts: [contact("email", email)] };
			const a = await add("Ana", mail),
				b = await add("Ben"),
				cal = await add("Cal", mail),
				d = await add("Dee");
			const cardId = await card();
			await saveCardDraft(
				c,
				cardId,
				draft({}, [], { sharedContacts: [cardContact("email", email)] }),
			);
			const row = required(
				(await reviews()).find((r) => r.subject_key === key.duplicateCard(cardId)),
			);
			const candidates = async () => {
				const payload = reviewPayload(await getReviewRow(c.db, row.id), "duplicate_person");
				expect.assert(payload.scope === "card");
				return payload.candidates.map((p) => p.personId);
			};
			expect(await candidates()).toEqual([a, cal]);
			await merge(a, b);
			await merge(cal, d);
			expect(await candidates()).toEqual([b, d]);
			const first = order === "merge";
			await undo(first ? a : cal);
			expect.soft(await candidates()).toEqual(first ? [a, d] : [b, cal]);
			await undo(first ? cal : a);
			expect(await getReviewRow(c.db, row.id)).toEqual(row);
		},
	);

	it("keeps refreshed card evidence on the keeper while restoring the other match", async () => {
		const email = "shared@example.org";
		const mail = { contacts: [contact("email", email)] };
		const a = await add("Ana", mail),
			b = await add("Ben"),
			cal = await add("Cal", mail),
			d = await add("Dee");
		const cardId = await card();
		const update = (latin: string) =>
			saveCardDraft(
				c,
				cardId,
				draft({ latin }, [], { sharedContacts: [cardContact("email", email)] }),
			);
		await update("New");
		const { id } = required(
			(await reviews()).find((r) => r.subject_key === key.duplicateCard(cardId)),
		);
		await merge(a, b);
		await merge(cal, d);
		await update("Ben");
		await undo(a);
		await undo(cal);
		expect(reviewPayload(await getReviewRow(c.db, id), "duplicate_person")).toMatchObject({
			candidates: [
				{ personId: b, reasons: ["email", "name"] },
				{ personId: cal, reasons: ["email"] },
			],
		});
	});

	it("undo preserves a refreshed face shortlist", async () => {
		const a = await add("Ann"),
			b = await add("Ben"),
			d = await add("Dee");
		const faceId = await insertFace(c, vec);
		const reference = await insertFace(c, vec, { personId: a });
		const { id } = await askFace(faceId);
		await merge(a, b);
		await checkFaceStep(c, assignFace(c.db, c.now().toISOString(), reference, d, { actor }));
		const refreshed = await getReviewRow(c.db, id);
		await undo(a);
		expect(await getReviewRow(c.db, id)).toEqual(refreshed);
	});

	it("a second tab cannot answer a face question after another tab answered it", async () => {
		const a = await add("Ann");
		await insertFace(c, vec, { personId: a });
		const face = await insertFace(c, vec);
		await checkFaceStep(c, suggestForFace(c.db, c.now().toISOString(), face));
		const id = required((await reviews())[0]).id;
		const hold = new Hold(readsTable("review_item"));
		const stale = answerReviewItem(
			{ ...c, db: c.db.withPlugin(hold) },
			id,
			{ action: "reject_face" },
			actor,
		);
		await hold.reached;
		try {
			await checkFaceStep(c, answer(id, { action: "dismiss" }));
		} finally {
			hold.release();
		}
		await expect(stale).rejects.toMatchObject({
			code: "conflict",
			message: "This question is already answered",
		});
		await expectOpenFaceMatches(c);
	});

	const logs = () => c.db.selectFrom("change_log").selectAll().orderBy("id").execute();
	async function restore() {
		const path = resolve(rt.dataDir, "round.zip");
		await writeInstallationBackup(c, createWriteStream(path));
		const fresh = await createTestRuntime();
		onTestFinished(() => fresh.dispose());
		c = fresh.ctx;
		await restoreBackup(c, path, { schemaVersion: schemaVersion(c.dialect) });
		return fresh;
	}

	const at = () => c.now().toISOString();
	const faceQ = async (faceId: string) => (await askFace(faceId)).id;
	const candidates = async (id: string) =>
		JSON.parse((await getReviewRow(c.db, id)).payload_json).candidates as {
			personId: string;
			similarity: number;
		}[];
	it.each(["012", "021", "102", "120", "201", "210"])(
		"three independent undos %s preserve both shortlists",
		async (order) => {
			const people = [await add("Ana"), await add("Ben"), await add("Dan")],
				keeper = await add("Keeper");
			for (const personId of people) await insertFace(c, vec, { personId });
			const faceId = await insertFace(c, vec);
			const f = await faceQ(faceId);
			const cardId = await card();
			const id = required(
				await openReviewItem(c.db, at(), {
					kind: "duplicate_person",
					cardId,
					subjectKey: key.duplicateCard(cardId),
					payload: {
						scope: "card",
						candidates: people.map((personId, i) => ({
							personId,
							score: 1 - i * 0.1,
							faceSimilarity: null,
							reasons: ["email"],
						})),
					},
				}),
			);
			await expectOpenFaceMatches(c);
			const before = await reviews();
			for (const a of people) await merge(a, keeper);
			expect(await candidates(f)).toHaveLength(1);
			expect(await candidates(id)).toHaveLength(1);
			const raw = await reviews();
			expect(raw.every((r) => r.payload_json.includes("candidateSources"))).toBe(true);
			if (order === "102") {
				const history = await logs();
				expect(JSON.stringify(history.filter((h) => h.entity_type === "merge"))).toMatch(
					/candidateSources/,
				);
				for (const h of history.filter((h) => h.entity_type === "merge")) {
					const changes = JSON.parse(required(h.after_json)).reviewChanges;
					expect(changes).toContainEqual(
						expect.objectContaining({
							before: expect.objectContaining({ id }),
							candidateMove: expect.any(String),
						}),
					);
					expect(changes).toContainEqual(
						expect.objectContaining({ before: expect.objectContaining({ id: f }) }),
					);
					expect(
						JSON.stringify(
							changes.filter((change: { before: { id: string } }) => change.before.id === f),
						),
					).not.toMatch(/candidateMove|moves/);
				}
				expect(JSON.stringify(history.filter((h) => h.entity_type === "person"))).not.toMatch(
					/candidateSources|candidateMove|evidenceFaceId/,
				);
				const fresh = await restore();
				expect(await reviews()).toEqual(raw);
				await expectOpenFaceMatches(c);
				const client = await signedInApp(fresh);
				for (const path of [
					"/api/review",
					"/api/export/contacts.json",
					"/api/export/contacts.csv",
					"/api/export/google.csv",
					"/api/export/contacts.vcf",
				]) {
					const res = await client.request(path);
					expect(res.status).toBe(200);
					expect(await res.text()).not.toMatch(/candidateSources|candidateMove|evidenceFaceId/);
				}
			}
			const remaining = new Set(people);
			for (const index of order) {
				const a = required(people[Number(index)]);
				await undo(a);
				remaining.delete(a);
				const wanted = [...new Set(people.map((p) => (remaining.has(p) ? keeper : p)))];
				expect((await candidates(id)).map((p) => p.personId)).toEqual(wanted);
			}
			expect(await reviews()).toEqual(before);
		},
	);
	const medium = embedding({ 1: 0.81, 2: 0.55 });
	const matchList = async (face: string) =>
		(await matchFace(c.db, face)).map(({ personId, similarity }) => ({ personId, similarity }));
	const reject = async (id: string, face: string) => {
		const { revision } = toReviewItem(await getReviewRow(c.db, id));
		await checkFaceStep(c, answerReviewItem(c, id, { action: "reject_face", revision }, "owner"));
		return (
			await c.db
				.selectFrom("face_rejection")
				.select("person_id")
				.where("face_id", "=", face)
				.execute()
		)
			.map((r) => r.person_id)
			.sort();
	};

	it("orders a new tie after one of two independent merges is undone", async () => {
		const b = await add("Ben"),
			d = await add("Dan"),
			x = await add("Xavier"),
			e = await add("Eva"),
			a = await add("Ana");
		for (const personId of [x, a]) await insertFace(c, vec, { personId });
		const face = await insertFace(c, vec),
			id = await faceQ(face);
		await merge(a, b);
		await merge(x, d);
		await checkFaceStep(c, assignFace(c.db, at(), await insertFace(c, vec), e, { actor: "owner" }));
		expect((await candidates(id)).map((p) => p.personId)).toEqual([b, d, e]);
		await undo(a);
		expect(await matchList(face)).toEqual(
			[d, e, a].map((personId) => ({ personId, similarity: 1 })),
		);
		expect.soft(await candidates(id)).toEqual(await matchList(face));
		await undo(x);
		expect(await candidates(id)).toEqual(await matchList(face));
	});

	it("keeps the matching face with its new owner when the evidence is reassigned on a detached card", async () => {
		const a = await add("Ana"),
			b = await add("Ben"),
			cardId = await card();
		const photoId = await insertPhoto(c, { cardId });
		const ref = await insertFace(c, medium, { photoId }),
			face = await insertFace(c, vec, { photoId: await insertPhoto(c, { cardId }) });
		const confirm = async (personId: string) =>
			confirmCard(
				c,
				cardId,
				{
					draft: draft({}, []),
					personId,
					isSelf: false,
					baseUpdatedAt: null,
					relationship: relationship(),
					faceIds: [ref],
				},
				"owner",
			);
		await checkFaceStep(c, confirm(a));
		const id = await faceQ(face);
		await merge(a, b);
		await checkFaceStep(c, detachCard(c, cardId, { removeAdded: false }, "owner"));
		expect(await getReviewRow(c.db, id)).toMatchObject({
			status: "dismissed",
			resolution_json: JSON.stringify({ reason: "no_candidates" }),
		});
		await checkFaceStep(c, confirm(b));
		expect((await candidates(id)).map((p) => p.personId)).toEqual([b]);
		await undo(a);
		expect((await matchList(face)).map((p) => p.personId)).toEqual([b]);
		expect.soft(await candidates(id)).toEqual(await matchList(face));
		expect.soft(await reject(id, face)).toEqual([b]);
	});

	it("reopens an automatic withdrawal when undo removes a copied rejection", async () => {
		const a = await add("Ana"),
			b = await add("Ben");
		const { id, faceId } = await faceQuestion(b);
		await checkFaceStep(
			c,
			applyFaceDecision(c, faceId, { action: "reject", personIds: [a] }, actor),
		);
		await merge(a, b);
		expect(await getReviewRow(c.db, id)).toMatchObject({
			status: "dismissed",
			resolution_json: JSON.stringify({ reason: "no_candidates" }),
		});
		await undo(a);
		expect(await getReviewRow(c.db, id)).toMatchObject({ status: "open", resolution_json: null });
		expect(await candidates(id)).toEqual([{ personId: b, similarity: 1 }]);
	});

	it("loads confirmations once per merge and undo and skips unchanged questions", async () => {
		const a = await add("Ana"),
			b = await add("Ben"),
			d = await add("Dan");
		let reads = 0,
			writes = 0,
			statusWrites = 0;
		const db = c.db.withPlugin({
			transformQuery({ node }) {
				if (
					readsTable("face")(node) &&
					JSON.stringify(node).includes('"embedding"') &&
					JSON.stringify(node).includes('"active"')
				)
					reads++;
				if (writesColumn("review_item", "payload_json")(node)) writes++;
				if (
					writesColumn("review_item", "status")(node) &&
					writesColumn("review_item", "payload_json")(node)
				)
					statusWrites++;
				return node;
			},
			async transformResult({ result }) {
				return result;
			},
		});
		const measured = { ...c, db };
		await checkFaceStep(c, mergePeople(measured, b, a, actor));
		await checkFaceStep(c, undoMergePeople(measured, a, actor));
		expect(reads).toBe(0);
		const ref = await insertFace(c, vec);
		await checkFaceStep(c, assignFace(db, at(), ref, a, { actor }));
		expect(reads).toBe(0);
		const different = embedding({ 2: 1 });
		await insertFace(c, different, { personId: d });
		await askFace(await insertFace(c, different));
		for (let n = 0; n < 3; n++) await askFace(await insertFace(c, vec));
		await checkFaceStep(c, mergePeople(measured, b, a, actor));
		expect([reads, writes]).toEqual([1, 3]);
		await checkFaceStep(c, undoMergePeople(measured, a, actor));
		expect([reads, writes]).toEqual([2, 6]);
		// A snapshot restore also writes status, even on questions still open.
		expect(statusWrites).toBe(0);
	});
	it("discards only the private card paths on closure and keeps a withdrawal closed on a draft edit", async () => {
		const a = await add("Ana", { contacts: [contact("email", "ana@example.org")] }),
			b = await add("Ben");
		const cardId = await card();
		const offer = () =>
			saveCardDraft(
				c,
				cardId,
				draft({}, [], { sharedContacts: [cardContact("email", "ana@example.org")] }),
			);
		await offer();
		const row = required((await reviews())[0]);
		await merge(a, b);
		expect((await getReviewRow(c.db, row.id)).payload_json).toContain("candidateSources");
		await saveCardDraft(c, cardId, draft({}, []));
		const closed = await getReviewRow(c.db, row.id);
		expect(closed.payload_json).not.toContain("candidateSources");
		expect(closed.status).toBe("dismissed");
		await undo(a);
		await offer();
		expect(await getReviewRow(c.db, row.id)).toEqual(closed);
	});

	it("discards the private card paths when the owner dismisses the question itself", async () => {
		const a = await add("Ana", { contacts: [contact("email", "ana@example.org")] }),
			b = await add("Ben");
		const cardId = await card();
		await saveCardDraft(
			c,
			cardId,
			draft({}, [], { sharedContacts: [cardContact("email", "ana@example.org")] }),
		);
		const row = required((await reviews())[0]);
		await merge(a, b);
		const moved = await getReviewRow(c.db, row.id);
		expect(moved.payload_json).toContain("candidateSources");
		const { revision } = toReviewItem(moved);
		await answerReviewItem(c, row.id, { action: "dismiss", revision }, actor);
		const closed = await getReviewRow(c.db, row.id);
		expect(closed.status).toBe("dismissed");
		expect(closed.payload_json).not.toContain("candidateSources");
		expect(reviewPayload(closed, "duplicate_person")).toMatchObject({
			candidates: [{ personId: b }],
		});
	});
});
