import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { embedding, insertFace } from "../../../test/helpers/faces.ts";
import { renderTestCard } from "../../../test/helpers/images.ts";
import { contact, identity, person } from "../../../test/helpers/people.ts";
import { createTestRuntime, type TestRuntime } from "../../../test/helpers/runtime.ts";
import type { PersonEdit } from "../../shared/edit.ts";
import type { PersonDetail } from "../../shared/model.ts";
import { reviewSubject } from "../../shared/review.ts";
import type { AppContext } from "../context.ts";
import { createCard } from "./cards.ts";
import { matchFace, rejectFace, setAvatar } from "./faces.ts";
import { deleteCard, deletePerson } from "./lifecycle.ts";
import {
	currentPersonId,
	mergeOrganizations,
	mergePeople,
	undoMergeOrganizations,
	undoMergePeople,
} from "./merge.ts";
import { loadPersonDetails, loadPersonSummaries, snapshotPersonEdit } from "./people-read.ts";
import { applyPersonEdit } from "./person-edit.ts";
import { listReviewItems, openReviewItem } from "./review.ts";

describe("merging two records of one person", () => {
	let runtime: TestRuntime;
	let ctx: AppContext;
	let clock: number;

	beforeEach(async () => {
		clock = Date.parse("2026-12-26T09:00:00.000Z");
		runtime = await createTestRuntime({}, { now: () => new Date(clock) });
		ctx = runtime.ctx;
	});
	afterEach(async () => {
		await runtime.dispose();
	});

	const save = async (edit: PersonEdit, id: string | null = null) => {
		clock += 60_000;
		return (
			await ctx.db.transaction().execute((tx) =>
				applyPersonEdit(tx, ctx.now().toISOString(), id, edit, {
					actor: "owner",
					action: id === null ? "create" : "update",
					defaultRegion: "TW",
				}),
			)
		).personId;
	};
	const detail = async (id: string): Promise<PersonDetail> => {
		const [found] = await loadPersonDetails(ctx.db, [id]);
		if (found === undefined) throw new Error(`person ${id} not found`);
		return found;
	};
	/** What the owner sees of a person, without the timestamps a merge is allowed to touch. */
	const picture = async (id: string) => {
		const p = await detail(id);
		return {
			name: p.name,
			reading: p.reading,
			nickname: p.nickname,
			note: p.note,
			status: p.status,
			lastContactedDate: p.lastContactedDate,
			nextFollowupDate: p.nextFollowupDate,
			tags: p.tags.map((tag) => tag.name).sort(),
			cards: p.cards.map((card) => card.id).sort(),
			contacts: p.contacts.map((c) => [c.kind, c.value]),
			identities: p.identities.map((role) => ({
				id: role.id,
				organization: role.organization?.name.local,
				department: role.department,
				isPrimary: role.isPrimary,
				titles: role.titles.map((title) => [title.id, title.title.local]),
				contacts: role.contacts.map((c) => [c.id, c.kind, c.value, c.extension]),
				cardIds: [...role.cardIds].sort(),
			})),
		};
	};

	async function twoRecords() {
		const kept = await save(
			person(
				{ local: "王大明" },
				{
					note: "展場認識",
					tags: [{ name: "客戶", category: "relationship", source: "user" }],
					contacts: [contact("mobile", "0912-345-678")],
					identities: [
						identity({ local: "範例科技股份有限公司" }, [{ local: "經理" }], {
							isPrimary: true,
							contacts: [contact("phone", "(02) 2345-6789", { extension: "123" })],
						}),
					],
				},
			),
		);
		const merged = await save(
			person(
				{ latin: "David Wang" },
				{
					reading: "Wang Da Ming",
					note: "喜歡登山",
					lastContactedDate: "2026-11-20",
					tags: [
						{ name: "客戶", category: "relationship", source: "user" },
						{ name: "半導體", category: "industry", source: "ai" },
					],
					contacts: [contact("mobile", "+886 912 345 678"), contact("email", "david@home.example")],
					identities: [
						identity({ local: "範例科技股份有限公司" }, [{ local: "經理" }, { local: "發言人" }], {
							isPrimary: true,
							department: { local: "研發部", latin: "R&D" },
							contacts: [
								contact("phone", "02-23456789", { extension: "123" }),
								contact("phone", "02-23456789", { extension: "456" }),
								contact("email", "david.wang@example.com"),
							],
						}),
						identity({ local: "範例公會" }, [{ local: "理事" }], {
							organizationKind: "association",
							contacts: [contact("phone", "(02) 2777-0000")],
						}),
					],
				},
			),
		);
		// A card that shows the merged record's company role.
		const card = await createCard(ctx, { front: await renderTestCard() });
		const before = await detail(merged);
		const companyRole = before.identities.find((role) =>
			role.organization?.name.local.startsWith("範例科技"),
		);
		await ctx.db
			.updateTable("card")
			.set({ person_id: merged, status: "confirmed" })
			.where("id", "=", card.id)
			.execute();
		await ctx.db
			.insertInto("card_identity")
			.values({ card_id: card.id, identity_id: companyRole?.id ?? "" })
			.execute();
		return { kept, merged, cardId: card.id };
	}

	it("moves over what the kept record lacks and leaves out what it already has", async () => {
		const { kept, merged, cardId } = await twoRecords();
		await mergePeople(ctx, kept, merged, "owner");

		const result = await picture(kept);
		expect(result).toMatchObject({
			name: { local: "王大明", latin: "David Wang" },
			reading: "Wang Da Ming",
			note: "展場認識\n\n喜歡登山",
			lastContactedDate: "2026-11-20",
			tags: ["半導體", "客戶"],
			cards: [cardId],
			// The mobile number was already there; only the home e-mail address is new.
			contacts: [
				["mobile", "0912-345-678"],
				["email", "david@home.example"],
			],
		});
		expect(result.identities).toHaveLength(2);
		const [company, guild] = result.identities;
		expect(company).toMatchObject({
			organization: "範例科技股份有限公司",
			department: { local: "研發部", latin: "R&D" },
			isPrimary: true,
			cardIds: [cardId],
		});
		expect(company?.titles.map(([, title]) => title)).toEqual(["經理", "發言人"]);
		expect(company?.contacts.map(([, kind, value, extension]) => [kind, value, extension])).toEqual(
			[
				["phone", "(02) 2345-6789", "123"],
				["phone", "02-23456789", "456"],
				["email", "david.wang@example.com", ""],
			],
		);
		expect(guild).toMatchObject({ organization: "範例公會", isPrimary: false });
		expect(guild?.titles.map(([, title]) => title)).toEqual(["理事"]);

		// The merged record is hidden, and its id still leads to the person.
		expect((await detail(merged)).status).toBe("merged");
		expect(await currentPersonId(ctx.db, merged)).toBe(kept);
		const listed = await loadPersonSummaries(ctx.db, [kept, merged]);
		expect(listed.find((row) => row.id === kept)?.name).toEqual({
			local: "王大明",
			latin: "David Wang",
		});
		await expect(mergePeople(ctx, kept, merged, "owner")).rejects.toMatchObject({
			code: "conflict",
		});
		await expect(mergePeople(ctx, kept, kept, "owner")).rejects.toMatchObject({
			code: "bad_request",
		});
	});

	it("gives both records back exactly as they were when the merge is undone", async () => {
		const { kept, merged } = await twoRecords();
		const before = { kept: await picture(kept), merged: await picture(merged) };
		await mergePeople(ctx, kept, merged, "owner");
		clock += 60_000;
		expect(await undoMergePeople(ctx, merged, "owner")).toEqual({ keptId: kept });
		expect(await picture(kept)).toEqual(before.kept);
		expect(await picture(merged)).toEqual(before.merged);
		await expect(undoMergePeople(ctx, merged, "owner")).rejects.toMatchObject({ code: "conflict" });

		// Merging again after an undo works and uses the newer record.
		await mergePeople(ctx, kept, merged, "owner");
		await undoMergePeople(ctx, merged, "owner");
		expect(await picture(merged)).toEqual(before.merged);
	});

	it("keeps what was edited after the merge when the merge is undone", async () => {
		const { kept, merged } = await twoRecords();
		await mergePeople(ctx, kept, merged, "owner");
		// The owner corrects the name and note, and a new card adds a number to the kept record.
		const now = ctx.now().toISOString();
		await ctx.db
			.updateTable("person")
			.set({ name_latin: "David W. Wang", note: "新的備註", updated_at: now })
			.where("id", "=", kept)
			.execute();
		await undoMergePeople(ctx, merged, "owner");
		const after = await picture(kept);
		expect(after.name).toEqual({ local: "王大明", latin: "David W. Wang" });
		expect(after.note).toBe("新的備註");
		expect(after.reading).toBe("");
		expect((await picture(merged)).name).toEqual({ local: "", latin: "David Wang" });
	});

	it("answers the open question about the pair and carries other questions over", async () => {
		const { kept, merged } = await twoRecords();
		const at = ctx.now().toISOString();
		await openReviewItem(ctx.db, at, {
			kind: "duplicate_person",
			subjectKey: reviewSubject.duplicatePair(kept, merged),
			personId: kept,
			payload: {
				scope: "pair",
				personIds: [kept, merged],
				reasons: ["mobile"],
				faceSimilarity: null,
			},
		});
		await openReviewItem(ctx.db, at, {
			kind: "tag_suggestion",
			subjectKey: reviewSubject.tagSuggestion(merged),
			personId: merged,
			payload: { tags: [{ name: "登山", category: "custom" }] },
		});
		await mergePeople(ctx, kept, merged, "owner");
		const open = (await listReviewItems(ctx.db, { status: "open", limit: 50 })).items;
		expect(open.map((item) => [item.kind, item.personId])).toEqual([["tag_suggestion", kept]]);
		await undoMergePeople(ctx, merged, "owner");
		const reopened = (await listReviewItems(ctx.db, { status: "open", limit: 50 })).items;
		expect(reopened.map((item) => [item.kind, item.personId])).toEqual([
			["tag_suggestion", merged],
			["duplicate_person", kept],
		]);
	});

	it("erases merged records together with the person they became", async () => {
		const { kept, merged } = await twoRecords();
		const third = await save(person({ local: "王大明", latin: "Wang Daming" }));
		await mergePeople(ctx, merged, third, "owner");
		await mergePeople(ctx, kept, merged, "owner");
		expect(await currentPersonId(ctx.db, third)).toBe(kept);
		await expect(undoMergePeople(ctx, third, "owner")).rejects.toMatchObject({ code: "conflict" });
		await deletePerson(ctx, kept, { deleteCards: true }, "owner");
		expect(await ctx.db.selectFrom("person").select("id").execute()).toEqual([]);
		expect(await ctx.db.selectFrom("identity").select("id").execute()).toEqual([]);
		expect(await ctx.db.selectFrom("contact_point").select("id").execute()).toEqual([]);
		const log = await ctx.db.selectFrom("change_log").select(["entity_type", "action"]).execute();
		expect(log.filter((row) => row.entity_type === "merge")).toEqual([]);
	});

	it("merges two organisation records and takes it back", async () => {
		const a = await save(
			person(
				{ local: "林小美" },
				{ identities: [identity({ local: "範例國際" }, [{ local: "專員" }])] },
			),
		);
		const b = await save(
			person(
				{ local: "陳志明" },
				{
					identities: [identity({ latin: "Example International Inc." }, [{ latin: "Engineer" }])],
				},
			),
		);
		const orgOf = async (id: string) => {
			const organization = (await detail(id)).identities[0]?.organization;
			if (!organization) throw new Error("no organisation");
			return organization;
		};
		const local = await orgOf(a);
		const latin = await orgOf(b);
		expect(local.id).not.toBe(latin.id);

		await mergeOrganizations(ctx, local.id, latin.id, "owner");
		expect(await orgOf(b)).toMatchObject({
			id: local.id,
			name: { local: "範例國際", latin: "Example International Inc." },
		});
		const found = await ctx.db
			.selectFrom("person")
			.select("id")
			.where("search_text", "like", "%范例国际%")
			.execute();
		expect(found.map((row) => row.id).sort()).toEqual([a, b].sort());

		expect(await undoMergeOrganizations(ctx, latin.id, "owner")).toEqual({ keptId: local.id });
		expect(await orgOf(a)).toMatchObject({ id: local.id, name: { local: "範例國際", latin: "" } });
		expect(await orgOf(b)).toMatchObject({
			id: latin.id,
			name: { local: "", latin: "Example International Inc." },
		});
	});

	describe("what survives a merge and its undo", () => {
		it.each(["", "Call after lunch"])(
			"carries over the follow-up date while respecting a kept note of '%s'",
			async (note) => {
				const details = [
					contact("address", "", { valueLatin: "Office 3" }),
					contact("phone", "123"),
				];
				const kept = await save(
					person(
						{ latin: "Wang" },
						{ contacts: details, lastContactedDate: "2026-12-01", nextFollowupNote: note },
					),
				);
				const merged = await save(
					person(
						{ local: "王" },
						{
							contacts: details,
							lastContactedDate: "2026-10-01",
							nextFollowupDate: "2027-01-05",
							nextFollowupNote: "Call back",
							isSelf: true,
							identities: [identity({}, [{ local: "顧問" }])],
						},
					),
				);
				await mergePeople(ctx, kept, merged, "owner");
				expect(await detail(kept)).toMatchObject({
					isSelf: true,
					lastContactedDate: "2026-12-01",
					nextFollowupDate: "2027-01-05",
					nextFollowupNote: note || "Call back",
					contacts: [{ valueLatin: "Office 3" }, { value: "123" }],
					identities: [{ isPrimary: true, organization: null }],
				});
				await undoMergePeople(ctx, merged, "owner");
				expect(await detail(kept)).toMatchObject({
					isSelf: false,
					nextFollowupDate: null,
					nextFollowupNote: note,
					identities: [],
				});
				expect(await detail(merged)).toMatchObject({
					isSelf: true,
					identities: [{ isPrimary: true }],
				});
			},
		);

		it("moves the chosen portrait and keeps each person's rejected matches on undo", async () => {
			const kept = await save(person({ latin: "David" }));
			const merged = await save(person({ local: "王" }));
			const vector = embedding({ 2: 1 });
			await insertFace(ctx, vector, { personId: kept });
			const face = await insertFace(ctx, vector, { personId: merged });
			await setAvatar(ctx, merged, face, "owner");
			const both = await insertFace(ctx, vector);
			const one = await insertFace(ctx, vector);
			await rejectFace(ctx.db, ctx.now().toISOString(), both, [kept, merged]);
			await rejectFace(ctx.db, ctx.now().toISOString(), one, [merged]);
			await mergePeople(ctx, kept, merged, "owner");
			expect((await detail(kept)).avatarFaceId).toBe(face);
			expect(await matchFace(ctx.db, one)).toEqual([]);
			expect(await matchFace(ctx.db, both)).toEqual([]);
			await undoMergePeople(ctx, merged, "owner");
			expect((await detail(kept)).avatarFaceId).toBeNull();
			expect((await detail(merged)).avatarFaceId).toBe(face);
			expect((await matchFace(ctx.db, one)).map((c) => c.personId)).toEqual([kept]);
			expect(await matchFace(ctx.db, both)).toEqual([]);
		});

		it("preserves a corrected start date instead of rolling it back", async () => {
			const org = { latin: "Lin Studios" };
			const kept = await save(person({ latin: "Lin" }, { identities: [identity(org, [])] }));
			const merged = await save(
				person({ latin: "Lin" }, { identities: [identity(org, [], { startDate: "2025-02-01" })] }),
			);
			await mergePeople(ctx, kept, merged, "owner");
			const edit = await snapshotPersonEdit(ctx.db, kept);
			expect.assert(edit?.identities[0]);
			expect(edit.identities[0].startDate).toBe("2025-02-01");
			edit.identities[0].startDate = "2025-03-01";
			await save(edit, kept);
			await undoMergePeople(ctx, merged, "owner");
			expect((await detail(kept)).identities[0]?.startDate).toBe("2025-03-01");
			expect((await detail(merged)).identities[0]?.startDate).toBe("2025-02-01");
		});

		it("undoes a merge without reviving a deleted card or a removed role", async () => {
			const { kept, merged, cardId } = await twoRecords();
			await mergePeople(ctx, kept, merged, "owner");
			await deleteCard(ctx, cardId, "owner");
			await save(person({ local: "王大明" }), kept);
			await undoMergePeople(ctx, merged, "owner");
			expect((await detail(kept)).identities).toEqual([]);
			expect((await detail(merged)).cards).toEqual([]);
			expect((await detail(merged)).status).toBe("active");
		});

		it.each(["missing", "mismatched"])(
			"leaves people merged when the undo record is %s",
			async (state) => {
				const { kept, merged } = await twoRecords();
				const record = await mergePeople(ctx, kept, merged, "owner");
				const before = await picture(kept);
				// Reproduce an incomplete change log in the stored data.
				await ctx.db
					.updateTable("change_log")
					.set({
						after_json: state === "missing" ? null : JSON.stringify({ ...record, keptId: merged }),
					})
					.where("entity_type", "=", "merge")
					.where("entity_id", "=", merged)
					.execute();
				await expect(undoMergePeople(ctx, merged, "owner")).rejects.toMatchObject({
					code: "conflict",
					message: expect.stringContaining(state === "missing" ? "gone" : "does not match"),
				});
				expect(await currentPersonId(ctx.db, merged)).toBe(kept);
				expect(await picture(kept)).toEqual(before);
			},
		);

		it("refuses an organisation undo that points at the wrong record", async () => {
			const { merged } = await twoRecords();
			const [company, guild] = (await detail(merged)).identities.map((r) => r.organization?.id);
			expect.assert(company && guild);
			const record = await mergeOrganizations(ctx, company, guild, "owner");
			await ctx.db
				.updateTable("change_log")
				.set({ after_json: JSON.stringify({ ...record, keptId: guild }) })
				.where("entity_type", "=", "merge")
				.where("entity_id", "=", guild)
				.execute();
			await expect(undoMergeOrganizations(ctx, guild, "owner")).rejects.toMatchObject({
				code: "conflict",
				message: expect.stringContaining("does not match"),
			});
			expect((await detail(merged)).identities.map((r) => r.organization?.id)).toEqual([
				company,
				company,
			]);
		});

		it("refuses a self merge, a second organisation merge and a repeated undo", async () => {
			const { merged } = await twoRecords();
			const [company, guild] = (await detail(merged)).identities.map((r) => r.organization?.id);
			expect.assert(company && guild);
			await expect(mergeOrganizations(ctx, company, company, "owner")).rejects.toMatchObject({
				code: "bad_request",
			});
			await mergeOrganizations(ctx, company, guild, "owner");
			await expect(mergeOrganizations(ctx, guild, company, "owner")).rejects.toMatchObject({
				code: "conflict",
			});
			await undoMergeOrganizations(ctx, guild, "owner");
			await expect(undoMergeOrganizations(ctx, guild, "owner")).rejects.toMatchObject({
				code: "conflict",
			});
			expect((await detail(merged)).identities.map((r) => r.organization?.id)).toEqual([
				company,
				guild,
			]);
		});
	});
});
