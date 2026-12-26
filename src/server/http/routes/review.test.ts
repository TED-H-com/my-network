import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { signedInApp, type TestClient } from "../../../../test/helpers/http.ts";
import { person } from "../../../../test/helpers/people.ts";
import { createTestRuntime, type TestRuntime } from "../../../../test/helpers/runtime.ts";
import { personDetailSchema } from "../../../shared/model.ts";
import { reviewSubject } from "../../../shared/review.ts";
import { reviewAnswerResultSchema, reviewListSchema } from "../../../shared/review-answer.ts";
import { createApiToken } from "../../auth/tokens.ts";
import { savePerson } from "../../domain/people.ts";
import { openReviewItem } from "../../domain/review.ts";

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
