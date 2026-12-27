import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderTestCard } from "../../../test/helpers/images.ts";
import { contact, identity, person } from "../../../test/helpers/people.ts";
import { createTestRuntime, type TestRuntime } from "../../../test/helpers/runtime.ts";
import { editFromDetail } from "../../shared/edit.ts";
import type { AppContext } from "../context.ts";
import { createCard } from "./cards.ts";
import { readRole } from "./identity-merge.ts";
import { purgeCardRows } from "./lifecycle.ts";
import { mergeIdentities, undoMergeIdentities } from "./merge.ts";
import { deleteOrganization } from "./organizations.ts";
import { getPerson, savePerson } from "./people.ts";

describe("merging roles on one person", () => {
	let runtime: TestRuntime;
	let ctx: AppContext;
	beforeEach(async () => {
		runtime = await createTestRuntime();
		ctx = runtime.ctx;
	});
	afterEach(async () => runtime.dispose());

	async function seed() {
		const kept = identity({ latin: "TSMC" }, [{ local: "經理" }, { latin: "Analyst" }], {
			department: { local: "研發", latin: "" },
			isCurrent: false,
			startDate: "2021-05-01",
			endDate: "2023-02-01",
			contacts: [contact("email", "Work@example.com"), contact("phone", "0912-345-678")],
		});
		const merged = identity(
			{ local: "台灣積體電路製造" },
			[{ local: "經理", latin: "Manager" }, { latin: "Lead" }, { latin: "Intern" }],
			{
				isPrimary: true,
				department: { local: "業務", latin: "Sales" },
				note: "Workshop",
				startDate: "2018-03-04",
				endDate: "2024-01-02",
				contacts: [
					contact("email", "work@example.com"),
					contact("mobile", "0912-345-678"),
					contact("phone", "0912-345-678", { extension: "123" }),
				],
			},
		);
		for (const row of [kept, merged]) {
			const last = row.titles.at(-1);
			if (last) last.isCurrent = false;
		}
		const edit = person({ latin: "Jo Chen" }, { identities: [kept, merged] });
		const saved = await savePerson(ctx, null, { edit, baseUpdatedAt: null }, "owner");
		const [a, b] = saved.identities;
		if (!a || !b) throw new Error("Expected two roles");
		return { id: saved.id, keptId: b.id, mergedId: a.id, base: saved.updatedAt };
	}

	it("fills local titles, keeps the wider period and compares short numbers verbatim", async () => {
		const kept = identity({ latin: "Cove" }, [{ latin: "Lead" }], {
			isCurrent: false,
			startDate: "2019-01-01",
			endDate: "2025-01-01",
			contacts: [contact("phone", "123")],
		});
		const other = identity({ latin: "Cove" }, [{ local: "主管", latin: "Lead" }], {
			isCurrent: false,
			startDate: "2020-01-01",
			endDate: "2024-01-01",
			contacts: [contact("phone", "123"), contact("phone", "456")],
		});
		const edit = person(
			{ latin: "Su Yu" },
			{ identities: [kept, other, identity({ latin: "Bay" }, [])] },
		);
		const saved = await savePerson(ctx, null, { edit, baseUpdatedAt: null }, "owner");
		const [a, b] = saved.identities.filter((r) => !r.isCurrent);
		const current = saved.identities.find((r) => r.isCurrent);
		if (!a || !b || !current) throw new Error("Missing roles");
		await mergeIdentities(ctx, saved.id, a.id, b.id, "owner");
		const role = (await getPerson(ctx.db, saved.id)).identities.find((r) => r.id === a.id);
		expect(role).toMatchObject({
			startDate: kept.startDate,
			endDate: kept.endDate,
			titles: [{ title: { local: "主管", latin: "Lead" } }],
			contacts: [{ value: "123" }, { value: "456" }],
		});
		await mergeIdentities(ctx, saved.id, a.id, current.id, "owner");
		await undoMergeIdentities(ctx, saved.id, current.id, "owner");
		expect((await getPerson(ctx.db, saved.id)).identities.find((r) => r.id === current.id)).toEqual(
			current,
		);
	});

	it.each([
		"unknown version",
		"moved role",
		"reused role",
		"removed organisation",
		"reused contact",
		"deleted source card",
	])("refuses undo without losing later data after a %s", async (problem) => {
		const { id, keptId, mergedId } = await seed();
		const { db } = ctx;
		const other = await savePerson(
			ctx,
			null,
			{ edit: person({ latin: "Bo Yu" }), baseUpdatedAt: null },
			"owner",
		);
		if (problem === "deleted source card") {
			const card = await createCard(ctx, { front: await renderTestCard() });
			await db
				.updateTable("identity")
				.set({ source_card_id: card.id })
				.where("id", "=", mergedId)
				.execute();
		}
		const original = await readRole(db, id, mergedId);
		await mergeIdentities(ctx, id, keptId, mergedId, "owner");
		switch (problem) {
			case "unknown version":
				await db
					.updateTable("change_log")
					.set({ after_json: '{"version":2}' })
					.where("entity_id", "=", id)
					.where("action", "=", "merge_identity")
					.execute();
				break;
			case "moved role":
				await db
					.updateTable("identity")
					.set({ person_id: other.id })
					.where("id", "=", keptId)
					.execute();
				break;
			case "reused role":
				await db
					.insertInto("identity")
					.values({ ...original.identity, person_id: other.id })
					.execute();
				break;
			case "removed organisation":
				if (!original.identity.organization_id) throw new Error("Missing organisation");
				await deleteOrganization(ctx, original.identity.organization_id, "owner");
				break;
			case "reused contact": {
				const email = original.contacts.find((c) => c.kind === "email");
				if (!email) throw new Error("Missing email");
				await db
					.insertInto("contact_point")
					.values({ ...email, person_id: other.id, identity_id: null })
					.execute();
				break;
			}
			case "deleted source card":
				if (!original.identity.source_card_id) throw new Error("Missing card");
				await purgeCardRows(db, original.identity.source_card_id, ctx.now().toISOString());
				break;
		}
		const both = () => Promise.all([getPerson(db, id), getPerson(db, other.id)]);
		const before = await both();
		await expect(undoMergeIdentities(ctx, id, mergedId, "owner")).rejects.toMatchObject({
			code: "conflict",
			message: expect.stringContaining("cannot be undone"),
		});
		expect(await both()).toEqual(before);
	});

	it("fills a missing organization from the merged role and keeps a current role open", async () => {
		const kept = identity({}, [{ local: "顧問" }], { startDate: "2022-01-01" });
		const merged = identity({ latin: "TSMC" }, [{ latin: "Engineer" }], {
			isCurrent: false,
			startDate: "2019-01-01",
			endDate: "2021-12-31",
		});
		const edit = person({ latin: "Lin Mei" }, { identities: [kept, merged] });
		const saved = await savePerson(ctx, null, { edit, baseUpdatedAt: null }, "owner");
		const keptRole = saved.identities.find((row) => row.organization === null);
		const mergedRole = saved.identities.find((row) => row.organization !== null);
		if (!keptRole || !mergedRole?.organization) throw new Error("Expected two roles");
		const result = await mergeIdentities(
			ctx,
			saved.id,
			keptRole.id,
			mergedRole.id,
			"owner",
			saved.updatedAt,
		);
		expect(result).toMatchObject({ organizationsDiffer: false, organizationMerge: null });
		expect((await getPerson(ctx.db, saved.id)).identities).toMatchObject([
			{
				id: keptRole.id,
				organization: { id: mergedRole.organization.id },
				isCurrent: true,
				startDate: "2019-01-01",
				endDate: null,
			},
		]);

		await undoMergeIdentities(ctx, saved.id, mergedRole.id, "owner", result.updatedAt);
		const restored = (await getPerson(ctx.db, saved.id)).identities;
		expect(restored.find((row) => row.id === keptRole.id)).toMatchObject({
			organization: null,
			startDate: "2022-01-01",
			endDate: null,
		});
		expect(restored.find((row) => row.id === mergedRole.id)).toMatchObject({
			organization: { id: mergedRole.organization.id },
			isCurrent: false,
			endDate: "2021-12-31",
		});
	});

	it("combines title history, normalized details and overlapping cards, then restores every row exactly", async () => {
		const { id, keptId, mergedId, base } = await seed();
		const card = async (roleId: string) => {
			const { id: cardId } = await createCard(ctx, { front: await renderTestCard() });
			await ctx.db
				.updateTable("card")
				.set({ person_id: id, status: "confirmed" })
				.where("id", "=", cardId)
				.execute();
			await ctx.db
				.updateTable("identity_title")
				.set({ source_card_id: cardId })
				.where("identity_id", "=", roleId)
				.where("title_local", "=", "經理")
				.execute();
			await ctx.db
				.insertInto("card_identity")
				.values({ card_id: cardId, identity_id: roleId })
				.execute();
			return cardId;
		};
		const first = await card(keptId);
		const second = await card(mergedId);
		await ctx.db
			.insertInto("card_identity")
			.values({ card_id: first, identity_id: mergedId })
			.execute();
		await ctx.db
			.updateTable("contact_point")
			.set({ source_card_id: second })
			.where("identity_id", "=", mergedId)
			.execute();
		const both = () => Promise.all([readRole(ctx.db, id, keptId), readRole(ctx.db, id, mergedId)]);
		const [before, other] = await both();
		await ctx.db
			.updateTable("person")
			.set({ search_text: "", name_key_latin: "" })
			.where("id", "=", id)
			.execute();
		const publish = vi.spyOn(ctx.events, "publish");
		const result = await mergeIdentities(ctx, id, keptId, mergedId, "owner", base);
		expect(result).toMatchObject({
			keptId,
			mergedId,
			organizationsDiffer: true,
			organizationMerge: {
				keptId: before.identity.organization_id,
				mergedId: other.identity.organization_id,
			},
		});
		expect(result.updatedAt).not.toBe(base);
		const detail = await getPerson(ctx.db, id);
		expect(detail.contacts).toEqual([]);
		expect(detail.identities).toMatchObject([
			{
				id: keptId,
				organization: { name: { latin: "TSMC" } },
				department: { local: "研發", latin: "Sales" },
				note: "Workshop",
				isCurrent: false,
				isPrimary: true,
				startDate: "2018-03-04",
				endDate: "2024-01-02",
				titles: [
					{ title: { latin: "Lead" } },
					{ title: { local: "經理", latin: "Manager" }, sourceCardId: first },
					{ title: { latin: "Intern" }, isCurrent: false },
					{ title: { latin: "Analyst" }, isCurrent: false },
				],
				contacts: [
					{ value: "Work@example.com" },
					{ kind: "phone" },
					{ kind: "mobile", sourceCardId: second },
					{ kind: "phone", extension: "123" },
				],
				cardIds: [second, first],
			},
		]);
		expect(await ctx.db.selectFrom("organization").select("status").execute()).toEqual([
			{ status: "active" },
			{ status: "active" },
		]);
		const keys = await ctx.db
			.selectFrom("person")
			.select(["name_key_latin", "search_text"])
			.where("id", "=", id)
			.executeTakeFirstOrThrow();
		expect(keys.name_key_latin).toContain("chen");
		expect(keys.search_text).toContain("workshop");
		expect(keys.search_text).not.toContain("積體");
		await expect(mergeIdentities(ctx, id, keptId, mergedId, "owner")).rejects.toMatchObject({
			code: "conflict",
		});
		await undoMergeIdentities(ctx, id, mergedId, "owner", result.updatedAt);
		expect(await both()).toEqual([before, other]);
		await expect(undoMergeIdentities(ctx, id, mergedId, "owner")).rejects.toMatchObject({
			code: "conflict",
		});
		expect(publish.mock.calls).toEqual([
			[{ type: "person", personId: id }],
			[{ type: "person", personId: id }],
		]);
		await mergeIdentities(ctx, id, keptId, mergedId, "owner");
		await undoMergeIdentities(ctx, id, mergedId, "owner");
		expect(await both()).toEqual([before, other]);
	});

	it("keeps title sources linked only for owned cards and detects a later unlink", async () => {
		const { id, keptId, mergedId } = await seed();
		const detached = await createCard(ctx, { front: await renderTestCard() });
		const owned = await createCard(ctx, { front: await renderTestCard() });
		await ctx.db
			.updateTable("card")
			.set({ person_id: id, status: "confirmed" })
			.where("id", "=", owned.id)
			.execute();
		for (const [roleId, cardId] of [
			[keptId, detached.id],
			[mergedId, owned.id],
		] as const) {
			await ctx.db
				.updateTable("identity_title")
				.set({ source_card_id: cardId })
				.where("identity_id", "=", roleId)
				.where("title_local", "=", "經理")
				.execute();
		}
		await mergeIdentities(ctx, id, keptId, mergedId, "owner");
		expect((await readRole(ctx.db, id, keptId)).cardIds).toEqual([owned.id]);
		await undoMergeIdentities(ctx, id, mergedId, "owner");
		expect((await readRole(ctx.db, id, keptId)).cardIds).toEqual([]);
		await mergeIdentities(ctx, id, keptId, mergedId, "owner");
		await ctx.db.deleteFrom("card_identity").where("identity_id", "=", keptId).execute();
		await expect(undoMergeIdentities(ctx, id, mergedId, "owner")).rejects.toMatchObject({
			code: "conflict",
		});
	});

	it("serializes competing merges at the same organization", async () => {
		const edit = person(
			{ latin: "Jo" },
			{
				identities: [
					identity({ latin: "Acorn" }, [{ latin: "Lead" }], { isPrimary: true }),
					identity({ latin: "Acorn" }, [{ local: "Lead" }], { isCurrent: false }),
				],
			},
		);
		const saved = await savePerson(ctx, null, { edit, baseUpdatedAt: null }, "owner");
		const [kept, merged] = saved.identities;
		if (!kept || !merged) throw new Error("Expected two roles");
		const merge = () =>
			mergeIdentities(ctx, saved.id, kept.id, merged.id, "owner", saved.updatedAt);
		const results = await Promise.allSettled([merge(), merge()]);
		expect(results).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					status: "fulfilled",
					value: expect.objectContaining({ organizationsDiffer: false, organizationMerge: null }),
				}),
				expect.objectContaining({
					status: "rejected",
					reason: expect.objectContaining({ code: "conflict" }),
				}),
			]),
		);
		expect((await getPerson(ctx.db, saved.id)).identities).toMatchObject([
			{
				id: kept.id,
				isPrimary: true,
				isCurrent: true,
				titles: [{ title: { latin: "Lead" } }, { title: { local: "Lead" } }],
			},
		]);
	});

	it("refuses a combined role over the edit limit without dropping titles", async () => {
		const edit = person(
			{ latin: "Jo" },
			{
				identities: [
					identity(
						{},
						Array.from({ length: 50 }, (_, i) => ({ latin: `Title ${i}` })),
					),
					identity({}, [{ latin: "Extra" }]),
				],
			},
		);
		const saved = await savePerson(ctx, null, { edit, baseUpdatedAt: null }, "owner");
		const [kept, merged] = saved.identities;
		if (!kept || !merged) throw new Error("Expected two roles");
		await expect(mergeIdentities(ctx, saved.id, kept.id, merged.id, "owner")).rejects.toMatchObject(
			{ code: "bad_request", details: { reason: "role_limit" } },
		);
		expect(await getPerson(ctx.db, saved.id)).toEqual(saved);
	});

	it("refuses self, cross-person and stale merges", async () => {
		const { id, keptId, mergedId } = await seed();
		const other = await seed();
		for (const invalid of [keptId, other.mergedId]) {
			await expect(mergeIdentities(ctx, id, keptId, invalid, "owner")).rejects.toMatchObject({
				code: "bad_request",
			});
		}
		await expect(
			mergeIdentities(ctx, id, keptId, mergedId, "owner", "stale"),
		).rejects.toMatchObject({ code: "conflict" });
		expect((await getPerson(ctx.db, id)).identities).toHaveLength(2);
	});

	it("rejects undo after a later edit, even with a fresh base", async () => {
		const { id, keptId, mergedId } = await seed();
		await mergeIdentities(ctx, id, keptId, mergedId, "owner");
		const current = await getPerson(ctx.db, id);
		const edit = editFromDetail(current);
		for (const role of edit.identities) role.note = "Changed";
		const saved = await savePerson(ctx, id, { edit, baseUpdatedAt: current.updatedAt }, "owner");
		await expect(
			undoMergeIdentities(ctx, id, mergedId, "owner", saved.updatedAt),
		).rejects.toMatchObject({ code: "conflict" });
		expect(await getPerson(ctx.db, id)).toEqual(saved);
	});

	it("detects a changed child without relying on the person timestamp", async () => {
		const { id, keptId, mergedId } = await seed();
		const result = await mergeIdentities(ctx, id, keptId, mergedId, "owner");
		await ctx.db
			.updateTable("contact_point")
			.set({ label: "Edited" })
			.where("identity_id", "=", keptId)
			.execute();
		await expect(
			undoMergeIdentities(ctx, id, mergedId, "owner", result.updatedAt),
		).rejects.toMatchObject({ code: "conflict" });
		expect((await getPerson(ctx.db, id)).identities).toHaveLength(1);
	});
});
