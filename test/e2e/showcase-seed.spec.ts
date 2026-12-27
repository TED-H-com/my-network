import { cardDetailSchema, dashboardSchema } from "../../src/shared/api.ts";
import { displayText } from "../../src/shared/bilingual.ts";
import { personDetailSchema } from "../../src/shared/model.ts";
import { reviewListSchema } from "../../src/shared/review-answer.ts";
import { seed } from "../../tools/showcase/seed.ts";
import { expect, test } from "./support/fixtures.ts";

test.use({
	extraHTTPHeaders: async ({ server }, use) => use({ Origin: server.url }),
});

test("showcase seed prepares the detail screens, portraits and open Review questions", async ({
	server,
	request,
}, info) => {
	test.skip(info.project.name !== "desktop");
	test.slow();
	const { ids, recipes, searchPhoto } = await seed(request, server);
	const dashboard = dashboardSchema.parse(await (await request.get("/api/dashboard")).json());
	expect(dashboard.counts).toEqual({
		people: 12,
		peopleWithFace: 8,
		organizations: 9,
		cards: 12,
		tags: 13,
	});
	expect(dashboard.drafts.count).toBe(2);
	expect(dashboard.drafts.items).toContainEqual(
		expect.objectContaining({ id: ids.draft, status: "draft" }),
	);
	expect(dashboard.review).toMatchObject({
		total: 5,
		byKind: { duplicate_person: 2, field_uncertain: 1, face_match: 1, tag_suggestion: 1 },
	});
	const duplicates = reviewListSchema.parse(
		await (await request.get("/api/review?kind=duplicate_person&status=open")).json(),
	);
	expect(duplicates.items).toHaveLength(2);
	expect(duplicates.items.some((item) => item.payload.scope === "pair")).toBe(true);

	const person = personDetailSchema.parse(
		await (await request.get(`/api/people/${ids.person}`)).json(),
	);
	expect(person.identities[0]?.organization?.id).toBe(ids.organization);
	const card = cardDetailSchema.parse(
		await (await request.get(`/api/cards/${ids.confirmed}`)).json(),
	);
	expect(card).toMatchObject({ status: "confirmed", personId: person.id });

	expect(searchPhoto.length).toBeGreaterThan(0);
	expect(recipes).toHaveLength(9);
	expect(new Set(recipes.map((recipe) => recipe.name)).size).toBe(9);
	expect(recipes[0]?.name).toBe(dashboard.self && displayText(dashboard.self.name));
	expect(recipes[1]?.name).toBe(displayText(person.name));
	for (const recipe of recipes) {
		expect(recipe.sources.length).toBeGreaterThanOrEqual(3);
		expect(recipe).toMatchObject({ detected: 1, normalizedDetected: 1 });
		expect(recipe.maxSimilarity).toBeLessThan(0.363);
	}
});
