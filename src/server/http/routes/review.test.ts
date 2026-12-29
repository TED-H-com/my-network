import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { draft, draftIdentity, relationship } from "../../../../test/helpers/drafts.ts";
import { embedding, insertFace } from "../../../../test/helpers/faces.ts";
import { signedInApp, type TestClient } from "../../../../test/helpers/http.ts";
import { renderTestCard } from "../../../../test/helpers/images.ts";
import { identity, person, personWithTags } from "../../../../test/helpers/people.ts";
import { createTestRuntime, type TestRuntime } from "../../../../test/helpers/runtime.ts";
import { editFromDetail, type IdentityEdit } from "../../../shared/edit.ts";
import { personDetailSchema, type ReviewItem } from "../../../shared/model.ts";
import { reviewSubject } from "../../../shared/review.ts";
import { reviewAnswerResultSchema, reviewListSchema } from "../../../shared/review-answer.ts";
import { createApiToken } from "../../auth/tokens.ts";
import { createCard } from "../../domain/cards.ts";
import { confirmCard, detachCard } from "../../domain/confirm.ts";
import { suggestForFace } from "../../domain/faces.ts";
import { deletePerson } from "../../domain/lifecycle.ts";
import {
	mergeIdentities,
	mergePeople,
	undoMergeIdentities,
	undoMergePeople,
} from "../../domain/merge.ts";
import { getPerson, savePerson } from "../../domain/people.ts";
import {
	closeReviewItems,
	getReviewRow,
	openReviewItem,
	reviewPayload,
} from "../../domain/review.ts";

describe("review over HTTP", () => {
	let runtime: TestRuntime;
	let client: TestClient;
	beforeEach(async () => {
		runtime = await createTestRuntime();
		client = await signedInApp(runtime);
	});
	afterEach(async () => {
		await runtime.dispose();
	});

	const tags = [{ name: "Optics", category: "industry" }] as const;
	const ask = async (latin: string) => {
		const { ctx } = runtime;
		const { id } = await savePerson(
			ctx,
			null,
			{ edit: person({ latin }), baseUpdatedAt: null },
			"owner",
		);
		const itemId = await openReviewItem(ctx.db, ctx.now().toISOString(), {
			kind: "tag_suggestion",
			personId: id,
			subjectKey: reviewSubject.tagSuggestion(id),
			payload: { tags: [...tags] },
		});
		if (itemId === null) throw new Error("Expected a new question");
		return { id, itemId };
	};
	const list = async (query: string) =>
		reviewListSchema.parse(await (await client.request(`/api/review?${query}`)).json());
	const answer = (itemId: string, body: unknown) =>
		client.request(`/api/review/${itemId}/answer`, {
			method: "POST",
			body: JSON.stringify(body),
		});

	async function historyOf(item: ReviewItem) {
		const { db } = runtime.ctx;
		return {
			row: await getReviewRow(db, item.id),
			log: await db.selectFrom("change_log").select("id").orderBy("id").execute(),
		};
	}

	const changed = { error: { code: "conflict", details: { reason: "review_changed" } } };
	const newer = { action: "title_history", decision: "card_is_newer" };

	async function titleQuestion() {
		const { ctx } = runtime;
		const company = { latin: "Company" };
		const name = { latin: "Ana" };
		const role = identity(company, [{ latin: "Lead" }], {
			department: { local: "", latin: "Sales" },
		});
		const edit = person(name, { identities: [role] });
		const saved = await savePerson(ctx, null, { edit, baseUpdatedAt: null }, "owner");
		const [stored] = saved.identities;
		expect.assert(stored);
		const card = await createCard(ctx, { front: await renderTestCard() });
		await confirmCard(
			ctx,
			card.id,
			{
				draft: draft(name, [
					draftIdentity(company, [{ latin: "Chief" }], {
						identityId: stored.id,
						department: { local: "", latin: "Marketing" },
					}),
				]),
				personId: saved.id,
				baseUpdatedAt: saved.updatedAt,
				isSelf: false,
				faceIds: [],
				relationship: relationship(),
			},
			"owner",
		);
		const [shown] = (await list("kind=title_history")).items;
		expect.assert(shown);
		expect(shown.payload).toMatchObject({
			department: { stored: { latin: "Sales" }, card: { latin: "Marketing" } },
			notOnCard: [{ title: { latin: "Lead" } }],
			added: [{ title: { latin: "Chief" } }],
		});
		const read = () => getPerson(ctx.db, saved.id);
		const current = await read();
		const changes = editFromDetail(current);
		const [live] = changes.identities;
		const [lead, chief] = live?.titles ?? [];
		expect.assert(live && lead && chief);
		const save = () =>
			savePerson(ctx, saved.id, { edit: changes, baseUpdatedAt: current.updatedAt }, "owner");
		return { shown, changes, live, lead, chief, save, read };
	}

	it("preserves a newer department and title until the owner answers the refreshed comparison", async () => {
		const { shown, live, lead, save, read } = await titleQuestion();
		live.department.latin = "Research";
		lead.title.latin = "President";
		const edited = await save();
		const [editedQuestion] = (await list("")).items;
		expect(editedQuestion?.revision).not.toBe(shown.revision);
		const before = await historyOf(shown);
		const response = await answer(shown.id, { ...newer, revision: shown.revision });
		expect(response.status).toBe(409);
		expect(await response.json()).toMatchObject(changed);
		expect(await read()).toEqual(edited);

		const [fresh] = (await list("")).items;
		expect.assert(fresh && fresh.id === shown.id);
		expect(await historyOf(shown)).toEqual(before);
		expect(fresh).toEqual(editedQuestion);
		expect(fresh.revision).not.toBe(shown.revision);
		expect(fresh.payload).toMatchObject({
			department: { stored: { latin: "Research" }, card: { latin: "Marketing" } },
			notOnCard: [{ id: lead.id, title: { latin: "President" } }],
			added: [{ title: { latin: "Chief" } }],
		});
		const accepted = await answer(fresh.id, { ...newer, revision: fresh.revision });
		expect(accepted.status).toBe(200);
		const { item } = reviewAnswerResultSchema.parse(await accepted.json());
		expect(item.payload).toEqual(fresh.payload);
		expect((await list("status=resolved")).items).toEqual([item]);
		const saved = reviewPayload(await getReviewRow(runtime.ctx.db, shown.id), "title_history");
		expect(saved.revision).toEqual(expect.any(String));
		expect(saved.revision).not.toBe(reviewPayload(before.row, "title_history").revision);
		expect((await read()).identities[0]).toMatchObject({
			department: { latin: "Marketing" },
			titles: [
				{ title: { latin: "President" }, isCurrent: false },
				{ title: { latin: "Chief" }, isCurrent: true },
			],
		});
		expect((await list("")).items).toEqual([]);
	});

	it("checks a department edit even when every title is unchanged", async () => {
		const { shown, live, save, read } = await titleQuestion();
		live.department.local = "業務部";
		const edited = await save();
		const before = await historyOf(shown);
		expect(
			await (await answer(shown.id, { ...newer, revision: shown.revision })).json(),
		).toMatchObject(changed);
		expect(await read()).toEqual(edited);
		const [fresh] = (await list("")).items;
		expect(fresh?.payload).toMatchObject({ department: { stored: { local: "業務部" } } });
		expect(await historyOf(shown)).toEqual(before);
	});

	it("keeps a renamed card title current when the owner retries Card is older", async () => {
		const { shown, chief, save, read } = await titleQuestion();
		chief.title.latin = "Director";
		const edited = await save();
		const older = { action: "title_history", decision: "card_is_older" };
		expect(
			await (await answer(shown.id, { ...older, revision: shown.revision })).json(),
		).toMatchObject(changed);
		expect(await read()).toEqual(edited);
		const [fresh] = (await list("")).items;
		expect.assert(fresh);
		expect(fresh.payload).toMatchObject({
			notOnCard: [{ title: { latin: "Lead" } }, { id: "", title: { latin: "Director" } }],
			added: [{ id: "", title: { latin: "Chief" } }],
		});
		expect((await answer(fresh.id, { ...older, revision: fresh.revision })).status).toBe(200);
		expect((await read()).identities[0]?.titles[1]).toMatchObject({
			title: { latin: "Director" },
			isCurrent: true,
		});
	});

	it("retires a comparison for a removed role when the guarded answer arrives", async () => {
		const { shown, changes, save, read } = await titleQuestion();
		changes.identities = [];
		const edited = await save();
		expect((await list("")).items[0]?.payload).toEqual(shown.payload);
		expect(
			await (await answer(shown.id, { ...newer, revision: shown.revision })).json(),
		).toMatchObject(changed);
		expect(await read()).toEqual(edited);
		expect((await list("")).items).toEqual([]);
		expect(
			JSON.parse((await getReviewRow(runtime.ctx.db, shown.id)).resolution_json ?? "{}"),
		).toEqual({ reason: "role_gone" });
	});

	it("compares a replacement title by its new ID and excludes past titles", async () => {
		const { shown, live, lead, save, read } = await titleQuestion();
		lead.isCurrent = false;
		live.titles.push({ id: null, title: { latin: "Director", local: "" }, isCurrent: true });
		const edited = await save();
		expect(
			await (await answer(shown.id, { ...newer, revision: shown.revision })).json(),
		).toMatchObject(changed);
		expect(await read()).toEqual(edited);
		const [fresh] = (await list("")).items;
		expect.assert(fresh);
		expect(fresh.payload.notOnCard).toEqual([
			{ id: edited.identities[0]?.titles[2]?.id, title: { latin: "Director", local: "" } },
		]);
		expect((await answer(fresh.id, { ...newer, revision: fresh.revision })).status).toBe(200);
		expect((await read()).identities[0]?.titles.map((t) => t.isCurrent)).toEqual([
			false,
			true,
			false,
		]);
	});

	it("applies an unguarded title decision to the original IDs after a later edit", async () => {
		const { shown, live, lead, save, read } = await titleQuestion();
		live.department.latin = "Research";
		lead.title.latin = "President";
		await save();
		expect((await answer(shown.id, newer)).status).toBe(200);
		expect((await read()).identities[0]).toMatchObject({
			department: { latin: "Marketing" },
			titles: [
				{ id: lead.id, title: { latin: "President" }, isCurrent: false },
				{ isCurrent: true },
			],
		});
	});

	it("returns review_changed for an already erased question and omits it on reload", async () => {
		const { id, itemId } = await ask("Ana");
		const [shown] = (await list("")).items;
		expect.assert(shown);
		await deletePerson(runtime.ctx, id, { deleteCards: false }, "owner");
		const body = { action: "accept_tags", tags };
		const response = await answer(itemId, { ...body, revision: shown.revision });
		expect(response.status).toBe(409);
		expect(await response.json()).toMatchObject(changed);
		expect((await list("")).items).toEqual([]);
		const legacy = await answer(itemId, body);
		expect(legacy.status).toBe(404);
		expect(await legacy.json()).toMatchObject({ error: { code: "not_found" } });
	});

	it("refuses a tag acceptance for the listed keeper after undo changes the recipient", async () => {
		const { ctx } = runtime;
		const { id, itemId } = await ask("Ana");
		const keeper = await savePerson(
			ctx,
			null,
			{ edit: person({ latin: "Ben" }), baseUpdatedAt: null },
			"owner",
		);
		await mergePeople(ctx, keeper.id, id, "owner");
		const [shown] = (await list("")).items;
		expect.assert(shown);
		expect(shown.personId).toBe(keeper.id);
		await undoMergePeople(ctx, id, "owner");
		const response = await answer(itemId, {
			action: "accept_tags",
			tags,
			revision: shown.revision,
		});
		expect(response.status).toBe(409);
		expect(await response.json()).toMatchObject({
			error: { code: "conflict", details: { reason: "review_changed" } },
		});
		expect(await ctx.db.selectFrom("person_tag").selectAll().execute()).toEqual([]);
		const [current] = (await list("")).items;
		expect(current).toMatchObject({ id: itemId, personId: id });
		expect(current?.revision).not.toBe(shown.revision);
		// Older clients still answer the current question.
		const legacy = await answer(itemId, { action: "accept_tags", tags });
		expect(await legacy.json()).toMatchObject({ personId: id, item: { status: "resolved" } });
	});

	it("keeps the question open when accepting three suggestions at 199 tags", async () => {
		const { ctx } = runtime;
		const edit = personWithTags("Ana", 199);
		const saved = await savePerson(ctx, null, { edit, baseUpdatedAt: null }, "owner");
		const offered = ["Optics", "Energy", "Transport"].map((name) => ({
			name,
			category: "industry" as const,
		}));
		const itemId = await openReviewItem(ctx.db, ctx.now().toISOString(), {
			kind: "tag_suggestion",
			personId: saved.id,
			subjectKey: reviewSubject.tagSuggestion(saved.id),
			payload: { tags: offered },
		});
		const [shown] = (await list("")).items;
		expect.assert(shown && shown.id === itemId);
		const body = { action: "accept_tags", tags: offered, revision: shown.revision };
		const history = () => ctx.db.selectFrom("change_log").select("id").orderBy("id").execute();
		const before = await history();
		const response = await answer(shown.id, body);
		expect(response.status).toBe(409);
		expect(await response.json()).toMatchObject({
			error: { code: "conflict", details: { reason: "tag_limit", limit: 200, atLimit: 1 } },
		});
		expect(await getPerson(ctx.db, saved.id)).toEqual(saved);
		expect(
			await ctx.db.selectFrom("tag").select("id").where("category", "=", "industry").execute(),
		).toEqual([]);
		expect(await history()).toEqual(before);
		expect((await list("")).items).toEqual([shown]);
		const retry = await answer(shown.id, { ...body, tags: offered.slice(0, 1) });
		expect(await retry.json()).toMatchObject({ item: { status: "resolved" } });
		expect((await getPerson(ctx.db, saved.id)).tags).toHaveLength(200);
	});

	it("keeps a revision across identical suggestions and replaces it on answer", async () => {
		const { ctx } = runtime;
		const { id, itemId } = await ask("Ana");
		const [shown] = (await list("")).items;
		expect.assert(shown);
		expect(shown.revision).toEqual(expect.any(String));
		await openReviewItem(ctx.db, ctx.now().toISOString(), {
			kind: "tag_suggestion",
			personId: id,
			subjectKey: reviewSubject.tagSuggestion(id),
			payload: { tags: [...tags] },
		});
		expect((await list("")).items[0]?.revision).toBe(shown.revision);
		const body = { action: "accept_tags", tags, revision: shown.revision };
		const response = await answer(itemId, body);
		expect(response.status).toBe(200);
		const { item } = reviewAnswerResultSchema.parse(await response.json());
		expect(item.revision).not.toBe(shown.revision);
		expect((await list("status=resolved")).items[0]?.revision).toBe(item.revision);
		expect(await (await answer(itemId, body)).json()).toMatchObject({
			error: { code: "conflict", details: { reason: "review_changed" } },
		});
	});

	it("checks the two listed IDs before accepting a duplicate answer", async () => {
		const { ctx } = runtime;
		const add = async (latin: string) => {
			const edit = person({ latin });
			return (await savePerson(ctx, null, { edit, baseUpdatedAt: null }, "owner")).id;
		};
		const a = await add("Ann");
		const b = await add("Dee");
		const id = await openReviewItem(ctx.db, ctx.now().toISOString(), {
			kind: "duplicate_person",
			subjectKey: reviewSubject.duplicatePair(a, b),
			personId: a,
			payload: { scope: "pair", personIds: [a, b], reasons: ["email"], faceSimilarity: null },
		});
		expect.assert(id);
		const different = (personIds: string[]) => answer(id, { action: "different", personIds });
		for (const ids of [[a], [a, b, a]]) expect((await different(ids)).status).toBe(400);
		for (const ids of [
			[a, `${b}\0extra`],
			[`${a} `, b],
			[a, a],
			["invalid", b],
		]) {
			const response = await different(ids);
			expect(response.status).toBe(409);
			expect(await response.json()).toMatchObject({
				error: { code: "conflict", message: "These contacts changed. Reload before answering." },
			});
		}
		const response = await different([a, b]);
		expect(response.status).toBe(200);
		expect(reviewAnswerResultSchema.parse(await response.json()).item).toMatchObject({
			id,
			status: "dismissed",
			payload: { personIds: [a, b] },
		});
	});

	it("refuses personIds on an unrelated question", async () => {
		const { id, itemId } = await ask("Ann");
		const { id: other } = await ask("Dee");
		const response = await answer(itemId, { action: "dismiss", personIds: [id, other] });
		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({
			error: { code: "bad_request", message: expect.stringContaining("personIds") },
		});
		const accept = await answer(itemId, { action: "accept_tags", tags, personIds: [id, other] });
		expect(accept.status).toBe(400);
		expect((await list("")).items).toHaveLength(2);
	});

	it("pages through questions with context, applies an answer once and updates counts", async () => {
		const first = await ask("Bob");
		const second = await ask("Jane");
		const page = await list("kind=tag_suggestion&limit=1");
		expect(page.items.map((item) => item.id)).toEqual([second.itemId]);
		expect(page.people[second.id]?.name.latin).toBe("Jane");
		expect(page.counts.tag_suggestion).toBe(2);
		expect((await list(`cursor=${page.nextCursor}`)).items.map((item) => item.id)).toEqual([
			first.itemId,
		]);
		expect((await list("kind=face_match")).items).toEqual([]);
		const response = await answer(second.itemId, { action: "accept_tags", tags });
		expect(reviewAnswerResultSchema.parse(await response.json())).toMatchObject({
			personId: second.id,
			item: { id: second.itemId, status: "resolved" },
		});
		const personResponse = await client.request(`/api/people/${second.id}`);
		expect(personDetailSchema.parse(await personResponse.json()).tags).toMatchObject([
			{ name: "Optics", source: "ai" },
		]);
		expect((await list("status=resolved")).items[0]?.id).toBe(second.itemId);
		expect((await list("")).counts.tag_suggestion).toBe(1);
		expect((await answer(second.itemId, { action: "dismiss" })).status).toBe(409);
	});

	it.each(["read", "write"] as const)(
		"omits Google questions before paging for a %s token",
		async (scope) => {
			const { ctx } = runtime;
			const at = ctx.now().toISOString();
			const visible = await ask("Jane");
			const { id: personId } = await savePerson(
				ctx,
				null,
				{ edit: person({ latin: "David" }), baseUpdatedAt: null },
				"owner",
			);
			const shared = {
				resourceName: "people/c2",
				etag: "v2",
				hash: "question",
				deferred: false,
				google: { notes: "In Google" },
			};
			await openReviewItem(ctx.db, at, {
				personId,
				kind: "google_conflict",
				subjectKey: reviewSubject.googleConflict(personId),
				payload: { ...shared, mine: { notes: "Local" } },
			});
			await openReviewItem(ctx.db, at, {
				personId,
				kind: "google_merged",
				subjectKey: reviewSubject.googleMerged("merged"),
				payload: {
					...shared,
					mergedId: "merged",
					mergedName: "Dave",
					linkedResourceName: "people/c3",
				},
			});
			await openReviewItem(ctx.db, at, {
				personId,
				kind: "google_deleted",
				subjectKey: reviewSubject.googleDeleted(personId),
				payload: { resourceName: "people/c4" },
			});
			expect((await list("kind=google")).items).toHaveLength(3);
			const { token } = await createApiToken(ctx.db, at, { name: scope, scope });
			const headers = { Authorization: `Bearer ${token}` };
			const page = async (query: string) => {
				const response = await client.request(`/api/review?${query}`, { headers });
				expect(response.status).toBe(200);
				return reviewListSchema.parse(await response.json());
			};
			const result = await page("limit=1");
			expect(result.items.map((item) => item.id)).toEqual([visible.itemId]);
			expect(result.nextCursor).toBeNull();
			expect(Object.keys(result.people)).toEqual([visible.id]);
			expect(result.counts).toMatchObject({
				google_conflict: 1,
				google_merged: 1,
				google_deleted: 1,
			});
			for (const kind of ["google", "google_deleted", "google_conflict", "google_merged"]) {
				expect(await page(`kind=${kind}`)).toMatchObject({
					items: [],
					people: {},
					nextCursor: null,
				});
			}
			await closeReviewItems(ctx.db, at, { personId }, "resolved", { decision: "stop" });
			expect((await list("status=resolved")).items).toHaveLength(3);
			expect((await page("status=resolved&kind=google")).items).toEqual([]);
		},
	);

	it("validates filters and answers before looking up an item", async () => {
		for (const response of [
			await client.request("/api/review?kind=bad"),
			await client.request("/api/review?status=bad"),
			await client.request("/api/review?limit=0"),
			await client.request("/api/review?cursor="),
			await answer("missing", { action: "merge" }),
		]) {
			expect(response.status).toBe(400);
			expect(await response.json()).toMatchObject({
				error: { details: { issues: expect.any(Array) } },
			});
		}
		expect((await answer("missing", { action: "dismiss" })).status).toBe(404);
	});

	it("lets a read token browse but leaves questions open", async () => {
		const { ctx } = runtime;
		const { itemId } = await ask("Jill");
		const { token } = await createApiToken(ctx.db, ctx.now().toISOString(), {
			name: "reader",
			scope: "read",
		});
		const headers = { Authorization: `Bearer ${token}` };
		expect((await client.anonymous("/api/review", { headers })).status).toBe(200);
		const response = await client.anonymous(`/api/review/${itemId}/answer`, {
			method: "POST",
			headers,
			body: JSON.stringify({ action: "dismiss" }),
		});
		expect(response.status).toBe(403);
		expect(await response.json()).toMatchObject({
			error: { details: { reason: "read_only_token" } },
		});
		expect((await list("")).items[0]?.id).toBe(itemId);
	});
	describe("Review after edits, merges and undo", () => {
		const actor = "owner";
		const org = { latin: "Cedar" };
		const title = (latin: string) => ({ latin, local: "" });
		const role = (latin: string, titles = ["Lead"], local = "") =>
			identity(org, titles.map(title), { department: { latin, local } });
		const add = (latin: string, ...identities: IdentityEdit[]) =>
			savePerson(
				runtime.ctx,
				null,
				{ edit: person({ latin }, { identities }), baseUpdatedAt: null },
				actor,
			);
		async function card(
			personId: string,
			identityId: string,
			titles = ["Lead"],
			department = "Printed",
			receivedDate: string | null = null,
			additionalBlocks: ReturnType<typeof draftIdentity>[] = [],
		) {
			const { ctx } = runtime;
			const { id } = await createCard(ctx, { front: await renderTestCard() });
			const result = await client.request(`/api/cards/${id}/confirm`, {
				method: "POST",
				body: JSON.stringify({
					draft: draft({}, [
						...additionalBlocks,
						draftIdentity(org, titles.map(title), { identityId, department: title(department) }),
					]),
					personId,
					baseUpdatedAt: (await getPerson(ctx.db, personId)).updatedAt,
					isSelf: false,
					faceIds: [],
					relationship: relationship({ receivedDate }),
				}),
			});
			expect(result.status).toBe(200);
			return id;
		}
		async function shown() {
			const res = await client.request("/api/review?kind=title_history");
			expect(res.status).toBe(200);
			const [item] = reviewListSchema.parse(await res.json()).items;
			expect.assert(item);
			expect(item.payload).not.toHaveProperty("otherCardId");
			expect(item.payload).not.toHaveProperty("blockIdentityId");
			expect(item.payload).not.toHaveProperty("revision");
			return item;
		}
		const decide = (item: ReviewItem, decision = "card_is_newer") =>
			client.request(`/api/review/${item.id}/answer`, {
				method: "POST",
				body: JSON.stringify({ action: "title_history", decision, revision: item.revision }),
			});
		async function refresh(item: ReviewItem, decision = "card_is_newer") {
			const before = await historyOf(item);
			const result = await decide(item, decision);
			expect(result.status).toBe(409);
			expect(await result.json()).toMatchObject({
				error: { details: { reason: "review_changed" } },
			});
			const next = await shown();
			expect(next.revision).not.toBe(item.revision);
			expect(await historyOf(item)).toEqual(before);
			return next;
		}
		async function change(id: string, editRole: (role: IdentityEdit) => void) {
			const { ctx } = runtime;
			const current = await getPerson(ctx.db, id);
			const edit = editFromDetail(current);
			const [first] = edit.identities;
			expect.assert(first);
			editRole(first);
			const response = await client.request(`/api/people/${id}`, {
				method: "PUT",
				body: JSON.stringify({ edit, baseUpdatedAt: current.updatedAt }),
			});
			expect(response.status).toBe(200);
		}
		it("returns the question with its card after a refused answer and role undo", async () => {
			const { ctx } = runtime;
			const ana = await add("Ana", role("Finance"), role("Sales"));
			const [kept, source] = ana.identities;
			expect.assert(kept && source);
			const id = await card(ana.id, source.id);
			const first = await shown();
			await mergeIdentities(ctx, ana.id, kept.id, source.id, actor);
			const next = await refresh(first);
			expect(next.payload.identityId).toBe(kept.id);
			expect(next.payload.department).toMatchObject({ stored: title("Finance") });
			await undoMergeIdentities(ctx, ana.id, source.id, actor);
			const pending = await refresh(next);
			const after = (await getPerson(ctx.db, ana.id)).identities;
			expect(after.find((r) => r.id === source.id)?.cardIds).toContain(id);
			expect({
				target: pending.payload.identityId,
				departments: after.map((r) => r.department.latin),
			}).toEqual({ target: source.id, departments: ["Finance", "Sales"] });
			expect(pending.personId).toBe(ana.id);
			expect((await decide(pending)).status).toBe(200);
			expect(
				(await getPerson(ctx.db, ana.id)).identities.map((role) => role.department.latin),
			).toEqual(["Finance", "Printed"]);
		});
		async function folded(dated = false, renew = true) {
			const { ctx } = runtime;
			const ana = await add("Ana", role("Sales"));
			const ben = await add("Ben", role("Sales", ["Lead"], "業務"));
			const [source] = ana.identities,
				[kept] = ben.identities;
			expect.assert(source && kept);
			if (dated) await card(ana.id, source.id, [], "", "2025-03-12");
			const id = await card(ana.id, source.id);
			const before = await shown();
			await mergePeople(ctx, ben.id, ana.id, actor);
			const item = await shown();
			expect(item.payload.identityId).toBe(kept.id);
			const next = renew ? await refresh(before, "keep_all") : item;
			expect(next).toEqual(item);
			return { ana, ben, source, kept, id, next };
		}
		it("returns the question with its card after a refused answer and person undo", async () => {
			const { ctx } = runtime;
			const { ana, ben, source, id, next } = await folded();
			expect(next.payload.department).toMatchObject({ stored: { local: "業務" } });
			await undoMergePeople(ctx, ana.id, actor);
			const pending = await refresh(next);
			expect((await getPerson(ctx.db, ana.id)).identities[0]?.cardIds).toContain(id);
			expect({
				person: pending.personId,
				target: pending.payload.identityId,
				keeper: (await getPerson(ctx.db, ben.id)).identities[0]?.department.latin,
			}).toEqual({ person: ana.id, target: source.id, keeper: "Sales" });
			expect((await decide(pending)).status).toBe(200);
			expect((await getPerson(ctx.db, ana.id)).identities[0]?.department.latin).toBe("Printed");
			expect((await getPerson(ctx.db, ben.id)).identities[0]?.department.latin).toBe("Sales");
		});
		it.each([true, false])(
			"erases the source's other card date after answer, undo and delete (refresh %s)",
			async (renew) => {
				const { ctx } = runtime;
				const { ana, next, id } = await folded(true, renew);
				expect(next.payload.otherCardsLatestDate).toBe("2025-03-12");
				const before = await getReviewRow(ctx.db, next.id);
				const resultOfAnswer = renew
					? await decide(next, "keep_all")
					: await client.request(`/api/review/${next.id}/answer`, {
							method: "POST",
							body: JSON.stringify({ action: "title_history", decision: "keep_all" }),
						});
				expect(resultOfAnswer.status).toBe(200);
				const answered = await getReviewRow(ctx.db, next.id);
				if (renew) expect(answered.payload_json).not.toBe(before.payload_json);
				else expect(answered.payload_json).toBe(before.payload_json);
				await undoMergePeople(ctx, ana.id, actor);
				await detachCard(ctx, id, { removeAdded: false }, actor);
				const third = await add("Cal");
				await confirmCard(
					ctx,
					id,
					{
						draft: draft({}, []),
						personId: third.id,
						baseUpdatedAt: third.updatedAt,
						isSelf: false,
						faceIds: [],
						relationship: relationship(),
					},
					actor,
				);
				await deletePerson(ctx, ana.id, { deleteCards: true }, actor);
				expect(
					await ctx.db
						.selectFrom("card")
						.select("id")
						.where("received_date", "=", "2025-03-12")
						.execute(),
				).toEqual([]);
				const result = reviewListSchema.parse(
					await (await client.request("/api/review?kind=title_history&status=resolved")).json(),
				);
				expect(result.items[0]?.id).toBe(next.id);
				expect.soft(result.items[0]?.payload.otherCardsLatestDate).toBeNull();
				const saved = await getReviewRow(ctx.db, next.id);
				expect(saved.status).toBe("resolved");
				expect(saved.payload_json).not.toContain("2025-03-12");
			},
		);
		it("includes a replacement with a new ID when the card's role has been folded", async () => {
			const { ctx } = runtime;
			const ana = await add("Ana", role("Sales", []), role("Sales"));
			const [kept, source] = ana.identities;
			expect.assert(kept && source);
			await card(ana.id, source.id, ["Chief"]);
			await mergeIdentities(ctx, ana.id, kept.id, source.id, actor);
			const item = await shown();
			await change(ana.id, (r) => {
				const lead = r.titles.find((t) => t.title.latin === "Lead");
				expect.assert(lead);
				lead.isCurrent = false;
				r.titles.push({ id: null, title: title("President"), isCurrent: true });
			});
			const next = await refresh(item);
			expect(next.payload.notOnCard).toMatchObject([{ title: title("President") }]);
		});
		it("keeps a currently printed title current when an earlier past row also matches", async () => {
			const { ctx } = runtime;
			const ana = await add("Ana", role("Sales", ["Lead", "Advisor"]));
			const [source] = ana.identities;
			expect.assert(source);
			await card(ana.id, source.id);
			const item = await shown();
			await change(ana.id, (r) => {
				const [lead, advisor] = r.titles;
				expect.assert(lead && advisor);
				advisor.title.latin = "Director";
				lead.isCurrent = false;
				r.titles.push({ id: null, title: title("Lead"), isCurrent: true });
			});
			const next = await refresh(item);
			expect((await decide(next)).status).toBe(200);
			const live = (await getPerson(ctx.db, ana.id)).identities[0]?.titles
				.filter((t) => t.isCurrent)
				.map((t) => t.title.latin);
			expect({ missing: next.payload.notOnCard, live }).toMatchObject({
				missing: [{ title: title("Director") }],
				live: ["Lead"],
			});
		});
		it("shows the current comparison on the first reload when a merge changes the revision too", async () => {
			const { ctx } = runtime;
			const ana = await add("Ana", role("Sales"));
			const ben = await add("Ben", role("Sales", ["Lead"], "業務"));
			const [source] = ana.identities;
			expect.assert(source);
			await card(ana.id, source.id);
			const first = await shown();
			await mergePeople(ctx, ben.id, ana.id, actor);
			const again = await refresh(first);
			expect(again.personId).toBe(ben.id);
			expect({
				department: again.payload.department,
				status: (await decide(again)).status,
			}).toMatchObject({ department: { stored: { local: "業務" } }, status: 200 });
		});
		it("checks the employer shown before writing to a role at another company", async () => {
			const { ctx } = runtime;
			const ana = await add("Ana", role("Sales"));
			const [source] = ana.identities;
			expect.assert(source);
			await card(ana.id, source.id, ["Chief"]);
			const first = await shown();
			expect(first.payload.organization).toEqual(title("Cedar"));
			await change(ana.id, (r) => {
				r.organizationId = null;
				r.organization = title("Oak");
			});
			const next = await refresh(first);
			expect(next.payload.organization).toEqual(title("Oak"));
			const after = (await getPerson(ctx.db, ana.id)).identities[0];
			expect({
				employer: after?.organization?.name,
				department: after?.department.latin,
				lead: after?.titles[0]?.isCurrent,
			}).toEqual({ employer: title("Oak"), department: "Sales", lead: true });
			expect((await decide(next)).status).toBe(200);
		});
		it("shows the printed counterpart of a formerly matching title after a rename", async () => {
			const ana = await add("Ana", role("Sales", ["Lead", "Advisor"]));
			const [source] = ana.identities;
			expect.assert(source);
			await card(ana.id, source.id, ["Lead"], "Sales");
			const first = await shown();
			await change(ana.id, (r) => {
				const [lead] = r.titles;
				expect.assert(lead);
				lead.title.latin = "President";
			});
			const next = await refresh(first);
			expect(next.payload.notOnCard).toMatchObject([
				{ title: title("President") },
				{ title: title("Advisor") },
			]);
			expect(next.payload.added).toEqual([{ id: "", title: title("Lead") }]);
		});
		it("keeps the effect of Card is older visible after a translation is added", async () => {
			const { ctx } = runtime;
			const ana = await add("Ana", role("Sales"));
			const [source] = ana.identities;
			expect.assert(source);
			await card(ana.id, source.id, ["Chief"]);
			const first = await shown();
			await change(ana.id, (r) => {
				const chief = r.titles.find((t) => t.title.latin === "Chief");
				expect.assert(chief);
				chief.title.local = "主管";
			});
			const next = await refresh(first, "card_is_older");
			expect(next.payload.notOnCard).toEqual([{ id: source.titles[0]?.id, title: title("Lead") }]);
			expect((await decide(next, "card_is_older")).status).toBe(200);
			const chief = (await getPerson(ctx.db, ana.id)).identities[0]?.titles.find(
				(t) => t.title.latin === "Chief",
			);
			expect(chief?.isCurrent).toBe(false);
			expect(next.payload.added).toEqual([
				{ id: chief?.id, title: { latin: "Chief", local: "主管" } },
			]);
			expect(JSON.stringify(next.payload)).toContain("主管");
		});
		it("does not change a current match or a past title while retiring a replacement", async () => {
			const { ctx } = runtime;
			const ana = await add("Ana", role("Sales", ["Lead", "Advisor"]));
			const [source] = ana.identities;
			expect.assert(source);
			await card(ana.id, source.id, ["Lead", "Chief"]);
			const item = await shown();
			await change(ana.id, (r) => {
				const advisor = r.titles.find((t) => t.title.latin === "Advisor");
				expect.assert(advisor);
				advisor.isCurrent = false;
				r.titles.push({ id: null, title: title("President"), isCurrent: true });
			});
			const next = await refresh(item);
			expect(next.payload.notOnCard).toMatchObject([{ title: title("President") }]);
			expect((await decide(next)).status).toBe(200);
			const after = (await getPerson(ctx.db, ana.id)).identities[0];
			expect(after?.titles.filter((t) => t.isCurrent).map((t) => t.title.latin)).toEqual([
				"Lead",
				"Chief",
			]);
		});
		it("returns the question to the source on undo without an intervening answer", async () => {
			const { ctx } = runtime;
			const ana = await add("Ana", role("Sales"));
			const ben = await add("Ben", role("Sales", ["Lead"], "業務"));
			const [source] = ana.identities;
			expect.assert(source);
			await card(ana.id, source.id);
			await mergePeople(ctx, ben.id, ana.id, actor);
			const before = await shown();
			await undoMergePeople(ctx, ana.id, actor);
			expect((await decide(before)).status).toBe(409);
			expect((await shown()).personId).toBe(ana.id);
		});
		it.each(["assign_face", "reject_face", "checked", "accept_tags", "dismiss"])(
			"checks the %s revision over HTTP after undo and accepts a fresh decision",
			async (action) => {
				const { ctx } = runtime;
				const ana = await add("Ana", role("Sales"));
				const ben = await add("Ben");
				const at = ctx.now().toISOString();
				const tags = [{ name: "Clay", category: "industry" as const }];
				const kind =
					action === "checked" || action === "dismiss"
						? "field_uncertain"
						: action === "accept_tags"
							? "tag_suggestion"
							: "face_match";
				if (kind === "face_match") {
					const vec = embedding({ 1: 1 });
					await insertFace(ctx, vec, { personId: ana.id });
					const faceId = await insertFace(ctx, vec);
					await suggestForFace(ctx.db, at, faceId);
				} else if (kind === "tag_suggestion") {
					await openReviewItem(ctx.db, at, {
						kind,
						personId: ana.id,
						subjectKey: reviewSubject.tagSuggestion(ana.id),
						payload: { tags },
					});
				} else {
					const id = await card(ana.id, ana.identities[0]?.id ?? "", ["Lead"], "Sales");
					await openReviewItem(ctx.db, at, {
						kind,
						personId: ana.id,
						cardId: id,
						subjectKey: reviewSubject.fieldUncertain(id),
						payload: {
							fields: [
								{ path: "identities[0].department.latin", value: "Sales", reason: "blurred" },
							],
						},
					});
				}
				const first = async () => {
					const [item] = reviewListSchema.parse(
						await (await client.request(`/api/review?kind=${kind}`)).json(),
					).items;
					expect.assert(item);
					return item;
				};
				const send = (item: ReviewItem, personId: string) =>
					client.request(`/api/review/${item.id}/answer`, {
						method: "POST",
						body: JSON.stringify({ action, revision: item.revision, tags, personId }),
					});
				await mergePeople(ctx, ben.id, ana.id, actor);
				const before = await first();
				await undoMergePeople(ctx, ana.id, actor);
				await change(ana.id, (r) => {
					r.department.latin = "Research";
				});
				const res = await send(before, ben.id);
				expect(res.status).toBe(409);
				expect(await res.json()).toMatchObject({
					error: { details: { reason: "review_changed" } },
				});
				const fresh = await first();
				expect((await send(fresh, ana.id)).status).toBe(200);
				expect((await getPerson(ctx.db, ana.id)).identities[0]?.department.latin).toBe("Research");
			},
		);
		it("refreshes the dates used to decide which card is newer", async () => {
			const ana = await add("Ana", role("Sales"));
			const [source] = ana.identities;
			expect.assert(source);
			const older = await card(ana.id, source.id, [], "", "2024-04-10");
			const newer = await card(ana.id, source.id, ["Chief"], "Printed", "2025-06-20");
			const first = await shown();
			expect(first.payload).toMatchObject({
				cardReceivedDate: "2025-06-20",
				otherCardsLatestDate: "2024-04-10",
			});
			const setDate = async (id: string, receivedDate: string) => {
				const result = await client.request(`/api/cards/${id}/relationship`, {
					method: "PUT",
					body: JSON.stringify(relationship({ receivedDate })),
				});
				expect(result.status).toBe(200);
				expect(await result.json()).toMatchObject({ relationship: { receivedDate } });
			};
			await setDate(older, "2026-02-10");
			await setDate(newer, "2023-06-20");
			await change(ana.id, (r) => {
				r.department.latin = "Research";
			});
			const next = await refresh(first);
			expect(next.payload).toMatchObject({
				department: { stored: { latin: "Research" } },
				cardReceivedDate: "2023-06-20",
				otherCardsLatestDate: "2026-02-10",
			});
		});
		it("ignores undated cards when it looks for the other card's date", async () => {
			const ana = await add("Ana", role("Sales"));
			const [source] = ana.identities;
			expect.assert(source);
			// An undated card sorts before the dated ones on Postgres and after them on SQLite.
			const undated = await card(ana.id, source.id, [], "");
			const dated = await card(ana.id, source.id, [], "", "2024-04-10");
			await card(ana.id, source.id, ["Chief"], "Printed", "2025-06-20");
			const first = await shown();
			expect(first.payload.otherCardsLatestDate).toBe("2024-04-10");
			const unlink = (id: string) =>
				change(ana.id, (r) => {
					expect(r.cardIds).toContain(id);
					r.cardIds = r.cardIds.filter((cardId) => cardId !== id);
				});
			await unlink(dated);
			const next = await refresh(first);
			expect(next.payload.otherCardsLatestDate).toBeNull();
			// The undated card was never part of the comparison, so the answer still stands.
			await unlink(undated);
			expect((await shown()).revision).toBe(next.revision);
			expect((await decide(next)).status).toBe(200);
		});
		it.each(["open", "answered"])(
			"keeps the other card's date on an %s question when an unrelated contact is deleted",
			async (state) => {
				const { ctx } = runtime;
				const ana = await add("Ana", role("Sales"));
				const cal = await add("Cal", role("Finance"));
				const [source] = ana.identities;
				const [other] = cal.identities;
				expect.assert(source && other);
				await card(ana.id, source.id, [], "", "2024-04-10");
				await card(cal.id, other.id, ["Lead"], "Finance", "2023-01-05");
				await card(ana.id, source.id, ["Chief"], "Printed", "2025-06-20");
				const item = await shown();
				expect(item.payload.otherCardsLatestDate).toBe("2024-04-10");
				if (state === "answered") expect((await decide(item, "keep_all")).status).toBe(200);
				const stored = await getReviewRow(ctx.db, item.id);
				expect(reviewPayload(stored, "title_history")).toMatchObject({
					otherCardsLatestDate: "2024-04-10",
					otherCardId: expect.any(String),
				});
				await deletePerson(ctx, cal.id, { deleteCards: true }, actor);
				expect(await getReviewRow(ctx.db, item.id)).toEqual(stored);
			},
		);
		it.each([true, false])(
			"does not apply the old card to a role the owner unlinked (guarded %s)",
			async (guarded) => {
				const { ctx } = runtime;
				const ana = await add("Ana", role("Sales"));
				const [source] = ana.identities;
				expect.assert(source);
				const id = await card(ana.id, source.id, ["Chief"]);
				const item = await shown();
				await change(ana.id, (r) => {
					expect(r.cardIds).toContain(id);
					r.cardIds = [];
				});
				const before = await historyOf(item);
				expect((await shown()).payload).toEqual(item.payload);
				expect(await historyOf(item)).toEqual(before);
				const res = guarded ? await decide(item) : await answer(item.id, newer);
				if (guarded) expect(await res.json()).toMatchObject(changed);
				else expect(await res.json()).toMatchObject({ item: { status: "dismissed" } });
				expect(await getReviewRow(ctx.db, item.id)).toMatchObject({
					status: "dismissed",
					resolution_json: JSON.stringify({ reason: "card_link_removed" }),
				});
				expect(await (await decide(item)).json()).toMatchObject(changed);
				const after = (await getPerson(ctx.db, ana.id)).identities[0];
				expect({
					status: res.status,
					linked: after?.cardIds,
					department: after?.department.latin,
					lead: after?.titles[0]?.isCurrent,
				}).toEqual({ status: guarded ? 409 : 200, linked: [], department: "Sales", lead: true });
			},
		);
		it("does not retire a printed addition marked past by the owner", async () => {
			const ana = await add("Ana", role("Sales"));
			const [source] = ana.identities;
			expect.assert(source);
			await card(ana.id, source.id, ["Chief"]);
			const item = await shown();
			await change(ana.id, (r) => {
				const chief = r.titles.find((t) => t.title.latin === "Chief");
				expect.assert(chief);
				chief.isCurrent = false;
			});
			const next = await refresh(item, "card_is_older");
			expect(next.payload.added).toMatchObject([{ id: "", title: title("Chief") }]);
			expect((await decide(next, "card_is_older")).status).toBe(200);
		});

		it("refuses an edit to just one date and saves the current other card on dismissal", async () => {
			const { ctx } = runtime;
			const ana = await add("Ana", role("Sales"));
			const [source] = ana.identities;
			expect.assert(source);
			const ben = await add("Ben", role("Finance"));
			const [unrelated] = ben.identities;
			expect.assert(unrelated);
			await card(ben.id, unrelated.id, [], "", "2028-01-01");
			await card(ana.id, source.id, [], "");
			const older = await card(ana.id, source.id, [], "", "2024-01-01");
			const other = await card(ana.id, source.id, [], "", "2025-01-01");
			await card(ana.id, source.id, [], "", "2025-01-01");
			await card(ana.id, source.id, ["Chief"], "Printed", "2026-01-01");
			const first = await shown();
			expect(first.payload.cardReceivedDate).toBe("2026-01-01");
			const raw = async () => reviewPayload(await getReviewRow(ctx.db, first.id), "title_history");
			expect(await raw()).toMatchObject({ otherCardId: other, otherCardsLatestDate: "2025-01-01" });
			const response = await client.request(`/api/cards/${older}/relationship`, {
				method: "PUT",
				body: JSON.stringify(relationship({ receivedDate: "2027-01-01" })),
			});
			expect(response.status).toBe(200);
			const next = await refresh(first);
			expect(next.payload.otherCardsLatestDate).toBe("2027-01-01");
			const dismiss = (item: ReviewItem) =>
				answer(item.id, { action: "dismiss", revision: item.revision });
			expect(await (await dismiss(first)).json()).toMatchObject(changed);
			const closed = reviewAnswerResultSchema.parse(await (await dismiss(next)).json()).item;
			expect(closed.status).toBe("dismissed");
			expect((await getReviewRow(ctx.db, first.id)).resolution_json).toBe(
				JSON.stringify({ by: actor }),
			);
			expect(closed.payload).toEqual(next.payload);
			expect(await raw()).toMatchObject({
				otherCardId: older,
				otherCardsLatestDate: "2027-01-01",
				revision: expect.any(String),
			});
			expect(await (await decide(next)).json()).toMatchObject(changed);
		});

		it("leaves a matching department and corrected additions alone on Card is newer", async () => {
			const { ctx } = runtime;
			const ana = await add("Ana", role("Sales"));
			const [source] = ana.identities;
			expect.assert(source);
			await card(ana.id, source.id, ["Lead", "Chief", "Analyst"]);
			const first = await shown();
			await change(ana.id, (r) => {
				r.department = { latin: "PRINTED", local: "印刷" };
				for (const ref of r.titles) if (ref.title.latin !== "Lead") ref.title.latin += " II";
			});
			const next = await refresh(first);
			expect(next.payload.department).toBeNull();
			expect(next.payload.notOnCard).toEqual(
				["Chief II", "Analyst II"].map((latin) => ({ id: "", title: title(latin) })),
			);
			expect(next.payload.added).toEqual(
				["Chief", "Analyst"].map((latin) => ({ id: "", title: title(latin) })),
			);
			const before = await getPerson(ctx.db, ana.id);
			const accepted = await decide(next);
			expect(accepted.status).toBe(200);
			expect(reviewAnswerResultSchema.parse(await accepted.json()).item.payload).toEqual(
				next.payload,
			);
			expect(await getPerson(ctx.db, ana.id)).toEqual(before);
		});

		it("does not match a title by punctuation alone", async () => {
			const ana = await add("Ana", role("Sales", ["Lead"]));
			const [source] = ana.identities;
			expect.assert(source);
			await card(ana.id, source.id, ["Chief"]);
			await change(ana.id, (r) => {
				const [lead] = r.titles;
				expect.assert(lead);
				lead.title.latin = "—";
				const chief = r.titles[1];
				expect.assert(chief);
				chief.isCurrent = false;
			});
			const next = await shown();
			expect(next.payload.notOnCard).toEqual([{ id: source.titles[0]?.id, title: title("—") }]);
			expect(next.payload.added).toEqual([{ id: "", title: title("Chief") }]);
		});

		it("reserves additions before matching repeated printed lines one to one in printed order", async () => {
			const { ctx } = runtime;
			const ana = await add("Ana", role("Sales", ["Lead", "Advisor"]));
			const [source] = ana.identities;
			expect.assert(source);
			await card(ana.id, source.id, ["  Lead  ", " ", "Chief", "Lead", "Chief", "Advisor"]);
			const item = await shown();
			const live = (await getPerson(ctx.db, ana.id)).identities[0]?.titles ?? [];
			const [lead, advisor, chief, repeated, secondChief] = live;
			expect.assert(lead && advisor && chief && repeated && secondChief);
			expect(item.payload.added).toEqual(
				[chief, repeated, secondChief].map(({ id, title }) => ({ id, title })),
			);
			await change(ana.id, (r) => {
				r.titles.reverse();
				for (const t of r.titles) {
					if (t.id === lead.id) t.title.latin = "Manager";
					if (t.id === advisor.id) t.title.latin = "Director";
				}
			});
			const next = await refresh(item);
			expect(next.payload.notOnCard).toEqual([
				{ id: advisor.id, title: title("Director") },
				{ id: lead.id, title: title("Manager") },
			]);
			expect(next.payload.added).toEqual([
				{ id: "", title: title("Lead") },
				{ id: chief.id, title: title("Chief") },
				{ id: repeated.id, title: title("Lead") },
				{ id: secondChief.id, title: title("Chief") },
				{ id: "", title: title("Advisor") },
			]);
			expect((await decide(next, "card_is_older")).status).toBe(200);
			expect(
				(await getPerson(ctx.db, ana.id)).identities[0]?.titles
					.filter((t) => t.isCurrent)
					.map((t) => t.id),
			).toEqual([advisor.id, lead.id]);
		});

		it("uses each matching current row once and leaves a replaced printed addition current", async () => {
			const ana = await add("Ana", role("Sales", ["Lead", "Lead", "Advisor"]));
			const [source] = ana.identities;
			expect.assert(source);
			await card(ana.id, source.id, ["Lead", "Lead", "Chief"]);
			await change(ana.id, (r) => {
				const second = r.titles[1],
					chief = r.titles[3];
				expect.assert(second && chief);
				second.isCurrent = false;
				chief.title.latin = "Director";
				r.titles.push({ id: null, title: title("Chief"), isCurrent: true });
			});
			const next = await shown();
			expect(next.payload.added).toEqual([{ id: "", title: title("Lead") }]);
			expect(next.payload.notOnCard).toMatchObject([
				{ title: title("Advisor") },
				{ id: "", title: title("Director") },
			]);
			expect((await decide(next)).status).toBe(200);
			expect(
				(await getPerson(runtime.ctx.db, ana.id)).identities[0]?.titles.map((t) => t.isCurrent),
			).toEqual([true, false, false, true, true]);
		});

		it.each([true, false])(
			"uses only the named legacy block or known rows (matching block %s)",
			async (matched) => {
				const { ctx } = runtime;
				const ana = await add("Ana", role("Sales", ["Lead", "Advisor"]), role("Finance", []));
				const [source, other] = ana.identities;
				expect.assert(source && other);
				await card(ana.id, source.id, ["Lead", "Chief"], "Sales", null, [
					draftIdentity({ latin: "Other" }, [{ latin: "Manager" }]),
				]);
				const item = await shown();
				const raw = reviewPayload(await getReviewRow(ctx.db, item.id), "title_history");
				delete raw.blockIdentityId;
				// A pre-upgrade comparison has only its current role ID. Folding that role
				// leaves no matching block, even though another block has printable text.
				await ctx.db
					.updateTable("review_item")
					.set({ payload_json: JSON.stringify(raw) })
					.where("id", "=", item.id)
					.execute();
				if (!matched) await mergeIdentities(ctx, ana.id, other.id, source.id, actor);
				await change(ana.id, (r) => {
					r.department.latin = "Research";
					if (!matched) r.titles.push({ id: null, title: title("Chief"), isCurrent: true });
					r.titles.push({ id: null, title: title("Manager"), isCurrent: true });
					const chief = r.titles.find((t) => t.title.latin === "Chief");
					expect.assert(chief);
					chief.title.latin = "Principal";
				});
				const next = await shown();
				expect(next.payload.department).toBeNull();
				expect(next.payload.added).toEqual([{ id: "", title: title("Chief") }]);
				expect(next.payload.notOnCard).toMatchObject([
					{ title: title("Advisor") },
					{ id: "", title: title("Principal") },
					...(matched ? [{ title: title("Manager") }] : []),
				]);
				expect((await decide(next)).status).toBe(200);
				const [after] = (await getPerson(ctx.db, ana.id)).identities;
				expect(after?.department.latin).toBe("Research");
				expect(after?.titles.filter((t) => t.isCurrent).map((t) => t.title.latin)).toEqual(
					matched ? ["Lead", "Principal"] : ["Lead", "Principal", "Chief", "Manager"],
				);
			},
		);

		it("keeps a corrected addition protected through undo and erases its stored text by ID", async () => {
			const { ctx } = runtime;
			const ana = await add("Ana", role("Sales"));
			const ben = await add("Ben", role("Sales"));
			const [source] = ana.identities;
			expect.assert(source);
			const id = await card(ana.id, source.id, ["Chief"]);
			await change(ana.id, (r) => {
				const chief = r.titles[1];
				expect.assert(chief);
				chief.title = title("Private correction");
			});
			const before = await shown();
			const dan = await add("Dan");
			await mergePeople(ctx, dan.id, ana.id, actor);
			await undoMergePeople(ctx, ana.id, actor);
			expect((await shown()).payload).toEqual(before.payload);
			expect(
				reviewPayload(await getReviewRow(ctx.db, before.id), "title_history").added,
			).toMatchObject([{ title: title("Chief") }]);
			await mergePeople(ctx, ben.id, ana.id, actor);
			const item = await shown();
			expect(item.payload.notOnCard).toEqual([
				{ id: expect.any(String), title: title("Lead") },
				{ id: "", title: title("Private correction") },
			]);
			expect(item.payload.added).toEqual([{ id: "", title: title("Chief") }]);
			expect((await decide(item, "keep_all")).status).toBe(200);
			await undoMergePeople(ctx, ana.id, actor);
			await detachCard(ctx, id, { removeAdded: false }, actor);
			await deletePerson(ctx, ana.id, { deleteCards: true }, actor);
			const saved = await getReviewRow(ctx.db, item.id);
			expect(saved.payload_json).not.toContain("Private correction");
			expect(saved.payload_json).toContain("Chief");
		});

		it("keeps the surviving printed department when undo combines questions from folded roles", async () => {
			const { ctx } = runtime;
			const ana = await add("Ana", role("Sales"), role("Sales"));
			const [kept, source] = ana.identities;
			expect.assert(kept && source);
			await card(ana.id, source.id, ["Chief"], "Printed", null, [
				draftIdentity(org, [title("Chief")], { identityId: kept.id, department: title("Finance") }),
			]);
			const original = (await list("kind=title_history")).items.find(
				(item) => item.payload.identityId === kept.id,
			);
			expect.assert(original);
			await mergeIdentities(ctx, ana.id, kept.id, source.id, actor);
			const ben = await add("Ben");
			await mergePeople(ctx, ben.id, ana.id, actor);
			await undoMergePeople(ctx, ana.id, actor);
			const survivor = await shown();
			expect(survivor.id).toBe(original.id);
			expect(survivor.payload.department).toEqual(original.payload.department);
			expect((await decide(survivor)).status).toBe(200);
			expect((await getPerson(ctx.db, ana.id)).identities[0]?.department).toEqual(title("Finance"));
		});

		it("matches both scripts to the original printed block after a role fold", async () => {
			const { ctx } = runtime;
			const ana = await add("Ana", role("Sales", []), role("Sales"));
			const [kept, source] = ana.identities;
			expect.assert(kept && source);
			await card(ana.id, source.id, ["Lead", "Chief"], "Printed", null, [
				draftIdentity(
					org,
					[
						{ local: "董事", latin: "Chief" },
						{ local: "顧問", latin: "Advisor" },
					],
					{ identityId: kept.id, department: title("Finance") },
				),
			]);
			await mergeIdentities(ctx, ana.id, kept.id, source.id, actor);
			await change(ana.id, (r) => {
				const director = r.titles.find((t) => t.title.local === "董事");
				const advisor = r.titles.find((t) => t.title.latin === "Advisor");
				expect.assert(director && advisor);
				director.title.local = "主管";
				advisor.title.latin = "";
			});
			const questions = (await list("kind=title_history")).items;
			expect(questions).toHaveLength(2);
			const [one, two] = questions;
			expect.assert(one && two);
			expect(one.payload).toMatchObject({
				department: { card: title("Printed") },
				added: [{ id: expect.any(String), title: { latin: "Chief", local: "主管" } }],
				notOnCard: [{ title: { local: "顧問" } }],
			});
			expect(two.payload).toMatchObject({
				department: { card: title("Finance") },
				added: [
					{ id: "", title: { local: "董事", latin: "Chief" } },
					{ id: expect.any(String), title: { local: "顧問", latin: "" } },
				],
				notOnCard: [{ id: "", title: { local: "主管" } }, { title: title("Lead") }],
			});
		});

		it("reserves the exact printed line when two additions share a Latin title", async () => {
			const ana = await add(
				"Ana",
				identity(org, [{ local: "丙", latin: "Lead" }], { department: title("Sales") }),
			);
			const [source] = ana.identities;
			expect.assert(source);
			const block = draftIdentity(
				org,
				[
					{ local: "甲", latin: "Lead" },
					{ local: "乙", latin: "Lead" },
					{ local: "丙", latin: "Lead" },
				],
				{ identityId: source.id, department: title("Printed") },
			);
			const { ctx } = runtime;
			const { id } = await createCard(ctx, { front: await renderTestCard() });
			await confirmCard(
				ctx,
				id,
				{
					draft: draft({}, [block]),
					personId: ana.id,
					baseUpdatedAt: ana.updatedAt,
					faceIds: [],
					isSelf: false,
					relationship: relationship(),
				},
				actor,
			);
			await change(ana.id, (r) => {
				const second = r.titles[1];
				expect.assert(second);
				second.isCurrent = false;
			});
			const item = await shown();
			const live = (await getPerson(ctx.db, ana.id)).identities[0]?.titles[2];
			expect.assert(live);
			expect(item.payload.notOnCard).toEqual([]);
			expect(item.payload.added).toEqual([
				{ id: "", title: block.titles[0] },
				{ id: live.id, title: block.titles[1] },
			]);
		});

		it("writes a department alone and never uses a title from a different role", async () => {
			const { ctx } = runtime;
			const ana = await add("Ana", role("Sales"), role("Finance"));
			const [source] = ana.identities;
			expect.assert(source);
			await card(ana.id, source.id);
			const item = await shown();
			expect(item.payload.notOnCard).toEqual([]);
			expect((await decide(item)).status).toBe(200);
			expect((await getPerson(ctx.db, ana.id)).identities.map((r) => r.department.latin)).toEqual([
				"Printed",
				"Finance",
			]);
		});

		it("dismisses a guarded legacy question whose saved role was absorbed before remapping", async () => {
			const { ctx } = runtime;
			const ana = await add("Ana", role("Sales"), role("Sales"));
			const [kept, source] = ana.identities;
			expect.assert(kept && source);
			await card(ana.id, source.id, ["Chief"]);
			const item = await shown();
			await mergeIdentities(ctx, ana.id, kept.id, source.id, actor);
			// Older merges left the pre-merge role ID in the saved payload.
			await ctx.db
				.updateTable("review_item")
				.set({ payload_json: JSON.stringify(item.payload) })
				.where("id", "=", item.id)
				.execute();
			const legacy = await shown();
			expect(legacy.payload).toEqual(item.payload);
			const before = await getPerson(ctx.db, ana.id);
			expect(await (await decide(legacy)).json()).toMatchObject(changed);
			expect(await getReviewRow(ctx.db, item.id)).toMatchObject({
				status: "dismissed",
				resolution_json: JSON.stringify({ reason: "role_gone" }),
			});
			expect(await getPerson(ctx.db, ana.id)).toEqual(before);
		});

		it("keeps a title question with no person readable until dismissal", async () => {
			const { ctx } = runtime;
			const ana = await add("Ana", role("Sales"));
			const [source] = ana.identities;
			expect.assert(source);
			await card(ana.id, source.id, ["Chief"]);
			const first = await shown();
			// Older records can have a null owner while the card survives.
			await ctx.db
				.updateTable("review_item")
				.set({ person_id: null })
				.where("id", "=", first.id)
				.execute();
			const before = await historyOf(first);
			expect((await shown()).payload).toEqual(first.payload);
			expect(await historyOf(first)).toEqual(before);
			expect(await (await decide(first)).json()).toMatchObject(changed);
			expect(await getReviewRow(ctx.db, first.id)).toMatchObject({
				status: "dismissed",
				resolution_json: JSON.stringify({ reason: "person_gone" }),
			});
		});

		it("keeps the same visible comparison bound to its stored question when a whole role moves", async () => {
			const { ctx } = runtime;
			const ana = await add("Ana", role("Sales"));
			const [source] = ana.identities;
			expect.assert(source);
			await card(ana.id, source.id, ["Chief"]);
			const before = await shown();
			const ben = await add("Ben");
			await mergePeople(ctx, ben.id, ana.id, actor);
			const next = await refresh(before);
			expect(next.payload).toEqual(before.payload);
			expect(next.personId).toBe(ben.id);
			const merged = await getPerson(ctx.db, ben.id);
			expect((await decide(next, "keep_all")).status).toBe(200);
			expect(await getPerson(ctx.db, ben.id)).toEqual(merged);
		});
	});
});
