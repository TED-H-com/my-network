import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { draft, draftIdentity, relationship } from "../../../test/helpers/drafts.ts";
import { runDuplicateScan } from "../../../test/helpers/duplicate-scan.ts";
import { embedding, insertFace } from "../../../test/helpers/faces.ts";
import { signedInApp } from "../../../test/helpers/http.ts";
import { renderTestCard } from "../../../test/helpers/images.ts";
import { contact, identity, person } from "../../../test/helpers/people.ts";
import { createTestRuntime, type TestRuntime } from "../../../test/helpers/runtime.ts";
import type { PersonEdit } from "../../shared/edit.ts";
import { newId } from "../../shared/ids.ts";
import { reviewSubject as key } from "../../shared/review.ts";
import { type ReviewAnswer, reviewAnswerResultSchema } from "../../shared/review-answer.ts";
import type { AppContext } from "../context.ts";
import { createCard, getCardDetail, saveCardRelationship } from "./cards.ts";
import { confirmCard } from "./confirm.ts";
import { suggestForFace } from "./faces.ts";
import { currentPersonId, mergePeople, undoMergeIdentities, undoMergePeople } from "./merge.ts";
import { organizationTargets } from "./organizations.ts";
import { getPerson, savePerson } from "./people.ts";
import { snapshotPersonEdit } from "./people-read.ts";
import { getReviewRow, openReviewItem } from "./review.ts";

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
	const merge = (a: string, b: string) => mergePeople(c, b, a, actor);
	const undo = (a: string) => undoMergePeople(c, a, actor);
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
			await suggestForFace(c.db, c.now().toISOString(), face);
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
			expect(
				(await get(b)).identities.flatMap((r) => r.titles).find((t) => t.id === prior.id)
					?.isCurrent,
			).toBe(false);
			const rejection = await answer(match.id, { action: "reject_face" });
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
		await suggestForFace(c.db, c.now().toISOString(), face);
		const pairId = required(await pair(a, e));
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
});
