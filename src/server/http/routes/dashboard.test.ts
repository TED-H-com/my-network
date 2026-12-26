import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { signedInApp, type TestClient } from "../../../../test/helpers/http.ts";
import { renderTestCard } from "../../../../test/helpers/images.ts";
import { person, wangDaming } from "../../../../test/helpers/people.ts";
import { createTestRuntime, type TestRuntime } from "../../../../test/helpers/runtime.ts";
import { dashboardSchema, storageInfoSchema } from "../../../shared/api.ts";
import { createApiToken } from "../../auth/tokens.ts";
import { createCard } from "../../domain/cards.ts";
import { savePerson } from "../../domain/people.ts";

describe("dashboard and storage over HTTP", () => {
	let runtime: TestRuntime;
	let client: TestClient;
	beforeEach(async () => {
		runtime = await createTestRuntime(
			{ MYNETWORK_TIME_ZONE: "UTC" },
			{ now: () => new Date("2026-12-26T10:00:00Z") },
		);
		client = await signedInApp(runtime);
	});
	afterEach(async () => {
		await runtime.dispose();
	});

	it("shows due contacts separately from the owner's profile and counts drafts", async () => {
		const { ctx } = runtime;
		const edit = {
			...wangDaming(),
			nextFollowupDate: "2026-12-26",
			nextFollowupNote: "Call after lunch",
		};
		await savePerson(ctx, null, { edit, baseUpdatedAt: null }, "owner");
		await savePerson(
			ctx,
			null,
			{ edit: person({ latin: "Owner" }, { isSelf: true }), baseUpdatedAt: null },
			"owner",
		);
		const card = await createCard(ctx, { front: await renderTestCard() });
		const response = await client.request("/api/dashboard");
		expect(response.status).toBe(200);
		expect(dashboardSchema.parse(await response.json())).toMatchObject({
			today: "2026-12-26",
			self: { name: { latin: "Owner" } },
			counts: { people: 1, organizations: 2, cards: 1 },
			drafts: { count: 1, items: [{ id: card.id }] },
			followups: {
				dueCount: 1,
				due: [{ person: { name: { local: "王大明" } }, note: "Call after lunch" }],
			},
		});
	});

	it("reports storage growth from an uploaded card", async () => {
		const info = async () =>
			storageInfoSchema.parse(await (await client.request("/api/settings/storage")).json());
		expect((await info()).files.count).toBe(0);
		await createCard(runtime.ctx, { front: await renderTestCard() });
		const after = await info();
		expect(after.files.bytes).toBeGreaterThan(0);
		expect(after.files.count).toBeGreaterThan(0);
		expect(after.maxUploadBytes).toEqual(runtime.config.maxUploadBytes);
		expect(after.database.location).toBe(runtime.ctx.databaseLocation);
	});

	it("requires authentication and accepts read tokens on both routes", async () => {
		const { ctx } = runtime;
		const { token } = await createApiToken(ctx.db, ctx.now().toISOString(), {
			name: "reader",
			scope: "read",
		});
		for (const path of ["/api/dashboard", "/api/settings/storage"]) {
			expect((await client.anonymous(path)).status).toBe(401);
			expect(
				(await client.anonymous(path, { headers: { Authorization: `Bearer ${token}` } })).status,
			).toBe(200);
		}
	});
});
