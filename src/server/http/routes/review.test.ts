import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { signedInApp, type TestClient } from "../../../../test/helpers/http.ts";
import { person, personWithTags } from "../../../../test/helpers/people.ts";
import { createTestRuntime, type TestRuntime } from "../../../../test/helpers/runtime.ts";
import { personDetailSchema } from "../../../shared/model.ts";
import { reviewSubject } from "../../../shared/review.ts";
import { reviewAnswerResultSchema, reviewListSchema } from "../../../shared/review-answer.ts";
import { createApiToken } from "../../auth/tokens.ts";
import { mergePeople, undoMergePeople } from "../../domain/merge.ts";
import { getPerson, savePerson } from "../../domain/people.ts";
import { closeReviewItems, openReviewItem } from "../../domain/review.ts";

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
});
