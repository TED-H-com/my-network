import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	cardContact,
	draft,
	draftIdentity,
	relationship,
	wangFirstCard,
} from "../../../test/helpers/drafts.ts";
import { runDuplicateScan } from "../../../test/helpers/duplicate-scan.ts";
import { embedding, insertFace, insertPhoto } from "../../../test/helpers/faces.ts";
import { renderTestCard } from "../../../test/helpers/images.ts";
import { personWithTags } from "../../../test/helpers/people.ts";
import { createTestRuntime, type TestRuntime } from "../../../test/helpers/runtime.ts";
import type { ConfirmRequest } from "../../shared/confirm.ts";
import type { CardDraft } from "../../shared/extraction.ts";
import { emptyExtraction } from "../../shared/extraction.ts";
import { newId } from "../../shared/ids.ts";
import type { PersonDetail } from "../../shared/model.ts";
import { reviewSubject } from "../../shared/review.ts";
import type { AppContext } from "../context.ts";
import { exclusiveGoogle } from "../google/lease.ts";
import { createCard, getCardDetail } from "./cards.ts";
import { confirmCard, detachCard, previewConfirm, resolveTitleHistory } from "./confirm.ts";
import { faceMatchesForFaces, setAvatar } from "./faces.ts";
import { archiveCard } from "./lifecycle.ts";
import { mergePeople } from "./merge.ts";
import { savePerson } from "./people.ts";
import { loadPersonDetails, snapshotPersonEdit } from "./people-read.ts";
import { listReviewItems, openReviewItem } from "./review.ts";
import { tagRow } from "./tags.ts";

function request(cardDraft: CardDraft, extra: Partial<ConfirmRequest> = {}): ConfirmRequest {
	return {
		draft: cardDraft,
		personId: null,
		baseUpdatedAt: null,
		isSelf: false,
		relationship: relationship(),
		faceIds: [],
		...extra,
	};
}

describe("confirming a card", () => {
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

	const tick = () => {
		clock += 60_000;
	};
	const newCard = async () => (await createCard(ctx, { front: await renderTestCard() })).id;
	const detail = async (id: string): Promise<PersonDetail> => {
		const [found] = await loadPersonDetails(ctx.db, [id]);
		if (found === undefined) throw new Error(`person ${id} not found`);
		return found;
	};
	const openItems = async () =>
		(await listReviewItems(ctx.db, { status: "open", limit: 50 })).items;

	/** Confirms 王大明's first card and returns the ids the later scenarios build on. */
	async function confirmFirst() {
		const cardId = await newCard();
		const result = await confirmCard(
			ctx,
			cardId,
			request(wangFirstCard(), {
				relationship: relationship({
					receivedDate: "2026-11-03",
					occasion: "半導體展 SEMICON",
					introducerText: "林小姐",
				}),
			}),
			"owner",
		);
		tick();
		return result;
	}

	it("refuses a direct card confirmation that would add a 201st tag", async () => {
		const edit = personWithTags("Ana", 200);
		const saved = await savePerson(ctx, null, { edit, baseUpdatedAt: null }, "owner");
		const cardId = await newCard();
		const next = draft(edit.name, [], { tags: [{ name: "Optics", category: "industry" }] });
		const input = request(next, { personId: saved.id, baseUpdatedAt: saved.updatedAt });
		await expect(confirmCard(ctx, cardId, input, "owner")).rejects.toMatchObject({
			code: "conflict",
			details: { reason: "tag_limit", limit: 200, atLimit: 1 },
		});
		expect(await detail(saved.id)).toEqual(saved);
		expect((await getCardDetail(ctx.db, cardId)).person).toBeNull();
		expect(
			await ctx.db.selectFrom("tag").select("id").where("name", "=", "Optics").execute(),
		).toEqual([]);
	});

	it("confirms a card for an older contact above 200 tags when it adds none", async () => {
		const edit = personWithTags("Ana", 200);
		const saved = await savePerson(ctx, null, { edit, baseUpdatedAt: null }, "owner");
		// A record saved before the limit applied to every path, as a restore keeps it.
		const at = new Date(clock).toISOString();
		const extra = tagRow(at, { name: "Group 201", category: "custom" });
		await ctx.db.insertInto("tag").values(extra).execute();
		await ctx.db
			.insertInto("person_tag")
			.values({ person_id: saved.id, tag_id: extra.id, source: "user", created_at: at })
			.execute();
		const before = await detail(saved.id);
		expect(before.tags).toHaveLength(201);
		tick();
		const cardId = await newCard();
		const next = draft(edit.name, [], { tags: [{ name: "Group 7", category: "custom" }] });
		const input = request(next, { personId: saved.id, baseUpdatedAt: before.updatedAt });
		const { personId } = await confirmCard(ctx, cardId, input, "owner");
		expect(personId).toBe(saved.id);
		expect((await detail(saved.id)).tags.map((tag) => tag.id).sort()).toEqual(
			before.tags.map((tag) => tag.id).sort(),
		);
	});

	it("creates a person with every role, title and script the card shows", async () => {
		const { cardId, personId, created, identityIds } = await confirmFirst();
		expect(created).toBe(true);
		expect(identityIds).toHaveLength(2);

		const wang = await detail(personId);
		expect(wang.name).toEqual({ local: "王大明", latin: "David Wang" });
		const [company, association] = wang.identities;
		expect(company?.isPrimary).toBe(true);
		expect(company?.organization?.name).toEqual({
			local: "範例科技股份有限公司",
			latin: "Example Technology Co., Ltd.",
		});
		expect(company?.titles.map((title) => title.title)).toEqual([
			{ local: "董事長", latin: "Chairman" },
			{ local: "執行長", latin: "" },
		]);
		expect(company?.cardIds).toEqual([cardId]);
		expect(association?.organization?.kind).toBe("association");
		expect(association?.cardIds).toEqual([cardId]);

		// The address is stored whole, in both scripts, exactly as printed.
		const address = company?.contacts.find((item) => item.kind === "address");
		expect(address?.value).toBe("台北市信義區信義路五段7號89樓");
		expect(address?.valueLatin).toBe("89F, No. 7, Sec. 5, Xinyi Rd., Xinyi Dist., Taipei City");
		expect(company?.contacts.find((item) => item.kind === "phone")).toMatchObject({
			value: "(02) 2345-6789 分機 123",
			normalized: "+886223456789",
			extension: "123",
			sourceCardId: cardId,
		});
		expect(wang.contacts.map((item) => item.normalized)).toEqual(["+886912345678"]);
		expect(wang.tags.map((tag) => tag.name).sort()).toEqual(["半導體", "客戶"]);

		const card = await ctx.db
			.selectFrom("card")
			.selectAll()
			.where("id", "=", cardId)
			.executeTakeFirstOrThrow();
		expect(card).toMatchObject({
			status: "confirmed",
			person_id: personId,
			received_date: "2026-11-03",
			occasion: "半導體展 SEMICON",
			introducer_text: "林小姐",
		});
		// How the card was received is searchable through the person.
		const person = await ctx.db
			.selectFrom("person")
			.select("search_text")
			.where("id", "=", personId)
			.executeTakeFirstOrThrow();
		expect(person.search_text).toContain("semicon");
	});

	it("adds a second card to the same person without replacing anything", async () => {
		const first = await confirmFirst();
		const before = await detail(first.personId);
		const secondCard = await newCard();
		// A newer card: different legal-form spelling, the English title for 執行長, a new title,
		// the same office number written differently, and a new e-mail address.
		const second = draft({ local: "王大明" }, [
			draftIdentity(
				{ local: "範例科技(股)公司" },
				[
					{ local: "執行長", latin: "CEO" },
					{ local: "技術長", latin: "CTO" },
				],
				{
					contacts: [
						cardContact("phone", "+886-2-2345-6789"),
						cardContact("email", "ceo@example.com"),
					],
				},
			),
		]);

		const preview = await previewConfirm(ctx, secondCard, {
			draft: second,
			personId: first.personId,
			isSelf: false,
			autoLink: true,
		});
		// The legal form does not make it a different company: the role is offered as a match.
		expect(preview.draft.identities[0]?.identityId).toBe(first.identityIds[0]);
		expect(preview.changes.map((change) => change.kind)).toEqual(
			expect.arrayContaining([
				"identity_matched",
				"title_filled",
				"title_added",
				"contact_added",
				"title_not_on_card",
			]),
		);
		expect(preview.questions).toHaveLength(1);
		expect(preview.questions[0]?.notOnCard).toEqual([{ local: "董事長", latin: "Chairman" }]);
		// A preview writes nothing.
		expect(await detail(first.personId)).toEqual(before);

		const result = await confirmCard(
			ctx,
			secondCard,
			request(preview.draft, { personId: first.personId, baseUpdatedAt: preview.baseUpdatedAt }),
			"owner",
		);
		expect(result.created).toBe(false);
		const wang = await detail(first.personId);
		expect(wang.identities).toHaveLength(2);
		const company = wang.identities[0];
		expect(
			company?.titles.map((title) => [title.title.local, title.title.latin, title.isCurrent]),
		).toEqual([
			["董事長", "Chairman", true],
			["執行長", "CEO", true],
			["技術長", "CTO", true],
		]);
		expect(company?.cardIds.sort()).toEqual([first.cardId, secondCard].sort());
		// Same number, written another way: still one entry, and its extension is untouched.
		const phones = company?.contacts.filter((item) => item.kind === "phone") ?? [];
		expect(phones).toHaveLength(1);
		expect(phones[0]).toMatchObject({ value: "(02) 2345-6789 分機 123", extension: "123" });
		expect(
			company?.contacts.filter((item) => item.kind === "email").map((item) => item.value),
		).toEqual(["david.wang@example.com", "ceo@example.com"]);
		expect(company?.department).toEqual({ local: "董事長室", latin: "" });

		// The system does not guess which card is newer; it asks.
		const items = await openItems();
		expect(items).toHaveLength(1);
		expect(items[0]).toMatchObject({
			kind: "title_history",
			personId: first.personId,
			cardId: secondCard,
		});
		expect(result.reviewItemIds).toEqual([items[0]?.id]);
	});

	it("marks titles as past only on the owner's answer, and keeps them", async () => {
		const first = await confirmFirst();
		const secondCard = await newCard();
		const second = draft({ local: "王大明" }, [
			draftIdentity({ local: "範例科技" }, [{ local: "榮譽董事長" }], {
				identityId: first.identityIds[0] ?? null,
				department: { local: "顧問室", latin: "" },
			}),
		]);
		await confirmCard(ctx, secondCard, request(second, { personId: first.personId }), "owner");
		tick();
		const [item] = await openItems();
		expect(item?.payload).toMatchObject({
			department: { stored: { local: "董事長室" }, card: { local: "顧問室" } },
		});
		// Nothing changed yet.
		let company = (await detail(first.personId)).identities[0];
		expect(company?.department.local).toBe("董事長室");
		expect(company?.titles.every((title) => title.isCurrent)).toBe(true);

		await resolveTitleHistory(ctx, item?.id ?? "", "card_is_newer", "owner");
		company = (await detail(first.personId)).identities[0];
		expect(company?.department.local).toBe("顧問室");
		expect(company?.titles.map((title) => [title.title.local, title.isCurrent])).toEqual([
			["董事長", false],
			["執行長", false],
			["榮譽董事長", true],
		]);
		expect(await openItems()).toHaveLength(0);
		await expect(
			resolveTitleHistory(ctx, item?.id ?? "", "keep_all", "owner"),
		).rejects.toMatchObject({
			code: "conflict",
		});
	});

	it("files an older card's titles as history when the owner says the card is older", async () => {
		const first = await confirmFirst();
		const oldCard = await newCard();
		const older = draft({ local: "王大明" }, [
			draftIdentity({ local: "範例科技" }, [{ local: "總經理" }], {
				identityId: first.identityIds[0] ?? null,
				historyDecision: "card_is_older",
			}),
		]);
		const result = await confirmCard(
			ctx,
			oldCard,
			request(older, { personId: first.personId }),
			"owner",
		);
		expect(result.reviewItemIds).toEqual([]);
		const company = (await detail(first.personId)).identities[0];
		expect(company?.titles.map((title) => [title.title.local, title.isCurrent])).toEqual([
			["董事長", true],
			["執行長", true],
			["總經理", false],
		]);
	});

	it("refuses a second confirmation, a stale preview and a foreign role", async () => {
		const first = await confirmFirst();
		await expect(
			confirmCard(ctx, first.cardId, request(wangFirstCard()), "owner"),
		).rejects.toMatchObject({
			code: "conflict",
		});
		const other = await newCard();
		await expect(
			confirmCard(
				ctx,
				other,
				request(draft({ local: "王大明" }, []), {
					personId: first.personId,
					baseUpdatedAt: "2020-01-01T00:00:00.000Z",
				}),
				"owner",
			),
		).rejects.toMatchObject({ code: "conflict" });
		await expect(
			confirmCard(
				ctx,
				other,
				request(
					draft({ local: "王大明" }, [
						draftIdentity({ local: "別家公司" }, [], { identityId: newId() }),
					]),
					{
						personId: first.personId,
					},
				),
				"owner",
			),
		).rejects.toMatchObject({ code: "bad_request" });
		const card = await ctx.db
			.selectFrom("card")
			.select("status")
			.where("id", "=", other)
			.executeTakeFirstOrThrow();
		expect(card.status).toBe("draft");
	});

	it("leaves nothing behind when a confirmation fails half-way", async () => {
		const cardId = await newCard();
		await expect(
			confirmCard(
				ctx,
				cardId,
				request(wangFirstCard(), { relationship: relationship({ introducerPersonId: newId() }) }),
				"owner",
			),
		).rejects.toMatchObject({ code: "bad_request" });
		await expect(
			confirmCard(ctx, cardId, request(wangFirstCard(), { faceIds: [newId()] }), "owner"),
		).rejects.toMatchObject({ code: "bad_request" });
		expect(await ctx.db.selectFrom("person").select("id").execute()).toEqual([]);
		expect(await ctx.db.selectFrom("organization").select("id").execute()).toEqual([]);
		// Only the capture itself is on record.
		expect(
			await ctx.db.selectFrom("change_log").select(["entity_type", "action"]).execute(),
		).toEqual([{ entity_type: "card", action: "create" }]);
	});

	it("keeps unreadable fields on the review list until the owner clears them", async () => {
		const cardId = await newCard();
		const at = ctx.now().toISOString();
		const uncertainDraft: CardDraft = {
			...wangFirstCard(),
			uncertain: [{ path: "sharedContacts[0].value", reason: "最後一碼模糊" }],
		};
		await openReviewItem(ctx.db, at, {
			kind: "field_uncertain",
			subjectKey: `field_uncertain:${cardId}`,
			cardId,
			payload: {
				fields: [
					{ path: "sharedContacts[0].value", reason: "最後一碼模糊", value: "0912-345-67?" },
				],
			},
		});
		const result = await confirmCard(ctx, cardId, request(uncertainDraft), "owner");
		const items = await openItems();
		expect(items).toHaveLength(1);
		expect(items[0]).toMatchObject({
			kind: "field_uncertain",
			personId: result.personId,
			payload: { fields: [{ path: "sharedContacts[0].value", value: "0912-345-678" }] },
		});

		// A card confirmed with nothing left in doubt closes its question.
		const clean = await newCard();
		await openReviewItem(ctx.db, at, {
			kind: "field_uncertain",
			subjectKey: `field_uncertain:${clean}`,
			cardId: clean,
			payload: { fields: [{ path: "person.name.local", reason: "反光", value: "林?華" }] },
		});
		await confirmCard(ctx, clean, request(draft({ local: "林美華" }, [])), "owner");
		expect((await openItems()).map((item) => item.cardId)).toEqual([cardId]);
	});

	it("detaches a card from the wrong person and takes back only what that card added", async () => {
		const first = await confirmFirst();
		const wrongCard = await newCard();
		const wrong = draft({ local: "王大明" }, [
			draftIdentity({ local: "無關企業有限公司" }, [{ local: "業務經理" }], {
				contacts: [cardContact("email", "sales@unrelated.example")],
			}),
		]);
		await confirmCard(ctx, wrongCard, request(wrong, { personId: first.personId }), "owner");
		tick();
		expect((await detail(first.personId)).identities).toHaveLength(3);

		const outcome = await detachCard(ctx, wrongCard, { removeAdded: true }, "owner");
		expect(outcome).toEqual({ personId: first.personId, personRemoved: false });
		const wang = await detail(first.personId);
		expect(wang.identities.map((identity) => identity.organization?.name.local)).toEqual([
			"範例科技股份有限公司",
			"台灣範例產業協會",
		]);
		expect(wang.cards.map((card) => card.id)).toEqual([first.cardId]);
		const card = await ctx.db
			.selectFrom("card")
			.selectAll()
			.where("id", "=", wrongCard)
			.executeTakeFirstOrThrow();
		expect(card).toMatchObject({ status: "draft", person_id: null, confirmed_at: null });
		// The draft is still on the card, ready to be confirmed for the right person.
		expect(JSON.parse(card.draft_json ?? "{}")).toMatchObject({
			person: { name: { local: "王大明" } },
		});
	});

	it("detaching the second contact's only card removes the scanned pair before any reload", async () => {
		const data = request(draft({ latin: "Ana Green" }, []));
		const first = await confirmCard(ctx, await newCard(), data, "owner");
		tick();
		const second = await confirmCard(ctx, await newCard(), data, "owner");
		await runDuplicateScan(ctx);
		const subject = reviewSubject.duplicatePair(first.personId, second.personId);
		const stored = () =>
			ctx.db
				.selectFrom("review_item")
				.selectAll()
				.where("subject_key", "=", subject)
				.executeTakeFirst();
		expect(await stored()).toMatchObject({ status: "open", person_id: first.personId });
		expect(await detachCard(ctx, second.cardId, { removeAdded: true }, "owner")).toMatchObject({
			personRemoved: true,
		});
		expect(await stored()).toBeUndefined();
	});

	it("protects a contact removed by detachment during a Google import", async () => {
		const first = await confirmFirst();
		await exclusiveGoogle(ctx, async () => {
			await expect(
				detachCard(ctx, first.cardId, { removeAdded: true }, "owner"),
			).rejects.toMatchObject({ details: { reason: "google_busy" } });
		});
		expect((await detail(first.personId)).cards.map((c) => c.id)).toEqual([first.cardId]);
	});
	it("removes a person who existed only because of the detached card", async () => {
		const first = await confirmFirst();
		const outcome = await detachCard(ctx, first.cardId, { removeAdded: true }, "owner");
		expect(outcome.personRemoved).toBe(true);
		expect(
			JSON.stringify(await ctx.db.selectFrom("change_log").selectAll().execute()),
		).not.toContain(first.personId);
		expect(await ctx.db.selectFrom("person").select("id").execute()).toEqual([]);
		expect(await ctx.db.selectFrom("identity").select("id").execute()).toEqual([]);
		// The same card can then be confirmed again.
		const again = await confirmCard(ctx, first.cardId, request(wangFirstCard()), "owner");
		expect(again.created).toBe(true);
	});

	it("treats a face assigned during confirmation as part of the same creation on detach", async () => {
		const cardId = await newCard();
		const face = await insertFace(ctx, embedding({ 3: 1 }), {
			photoId: await insertPhoto(ctx, { cardId }),
		});
		await confirmCard(ctx, cardId, request(wangFirstCard(), { faceIds: [face] }), "owner");
		expect((await detachCard(ctx, cardId, { removeAdded: true }, "owner")).personRemoved).toBe(
			true,
		);
	});

	it("links the face photographed with a card, so the person's next card finds them by face", async () => {
		// First meeting: a card and a photo of the person, confirmed together.
		const firstCard = await newCard();
		const firstFace = await insertFace(ctx, embedding({ 3: 1 }), {
			photoId: await insertPhoto(ctx, { cardId: firstCard }),
		});
		const first = await confirmCard(
			ctx,
			firstCard,
			request(wangFirstCard(), { faceIds: [firstFace] }),
			"owner",
		);
		let wang = await detail(first.personId);
		expect(wang.faces.map((face) => face.id)).toEqual([firstFace]);
		expect(wang.photos.map((photo) => photo.cardId)).toEqual([firstCard]);
		expect(wang.avatarSha).not.toBeNull();
		expect(await openItems()).toEqual([]);
		tick();

		// Months later: another card, in English only, from another organisation, with a new photo.
		// Nothing printed on it matches, but the face does.
		const secondCard = await newCard();
		const secondFace = await insertFace(ctx, embedding({ 3: 0.9, 4: 0.3 }), {
			photoId: await insertPhoto(ctx, { cardId: secondCard }),
		});
		const similarity = await faceMatchesForFaces(ctx.db, [secondFace]);
		expect([...similarity.keys()]).toEqual([first.personId]);
		expect(similarity.get(first.personId)).toBeGreaterThan(0.9);

		const english = draft({ latin: "Dave Wong" }, [
			draftIdentity({ latin: "Formosa Chip Alliance" }, [{ latin: "Board Director" }], {
				organizationKind: "association",
			}),
		]);
		const second = await confirmCard(
			ctx,
			secondCard,
			request(english, { personId: first.personId, faceIds: [secondFace] }),
			"owner",
		);
		expect(second.created).toBe(false);
		wang = await detail(first.personId);
		expect(wang.name).toEqual({ local: "王大明", latin: "David Wang" });
		expect(wang.identities.map((identity) => identity.organization?.name)).toEqual([
			{ local: "範例科技股份有限公司", latin: "Example Technology Co., Ltd." },
			{ local: "台灣範例產業協會", latin: "" },
			{ local: "", latin: "Formosa Chip Alliance" },
		]);
		expect(wang.cards.map((card) => card.id).sort()).toEqual([firstCard, secondCard].sort());
		expect(wang.faces.map((face) => face.id).sort()).toEqual([firstFace, secondFace].sort());

		// A third card whose photo was not chosen at confirmation is asked about, not assumed.
		const thirdCard = await newCard();
		const thirdFace = await insertFace(ctx, embedding({ 3: 0.95, 5: 0.2 }), {
			photoId: await insertPhoto(ctx, { cardId: thirdCard }),
		});
		const unrelated = await newCard();
		const unrelatedFace = await insertFace(ctx, embedding({ 3: 0.9, 4: 0.3 }), {
			photoId: await insertPhoto(ctx, { cardId: unrelated }),
		});
		await confirmCard(
			ctx,
			unrelated,
			request(draft({ local: "王大明" }, []), {
				personId: first.personId,
				faceIds: [unrelatedFace],
			}),
			"owner",
		);
		const [question] = await openItems();
		expect(question).toMatchObject({
			kind: "face_match",
			cardId: thirdCard,
			payload: { faceId: thirdFace, candidates: [{ personId: first.personId }] },
		});
	});

	it("records the owner's own card as their profile", async () => {
		const cardId = await newCard();
		const mine = draft({ local: "黃小明", latin: "Sam Huang" }, [
			draftIdentity({ local: "我的公司" }, [{ local: "創辦人", latin: "Founder" }], {
				isPrimary: true,
			}),
		]);
		const { personId } = await confirmCard(ctx, cardId, request(mine, { isSelf: true }), "owner");
		expect((await detail(personId)).isSelf).toBe(true);
	});

	describe("reviewing a second card", () => {
		it("fills a bilingual address and keeps distinct extensions without duplicating short numbers", async () => {
			const line = "02-2345-6789";
			const { personId } = await confirmCard(
				ctx,
				await newCard(),
				request(
					draft({ latin: "Lin" }, [], {
						sharedContacts: [
							cardContact("address", "", { valueLatin: "1 Park Rd" }),
							cardContact("phone", line, { extension: "21" }),
							cardContact("phone", "123"),
							cardContact("email", "", { valueLatin: "lin@example.test" }),
						],
					}),
				),
				"owner",
			);
			const next = draft({}, [], {
				sharedContacts: [
					cardContact("address", "公園路1號", { valueLatin: "1 Park Rd" }),
					cardContact("address", "公園路1號"),
					cardContact("phone", line, { extension: "21", label: "Reception" }),
					cardContact("phone", line, { extension: "22" }),
					cardContact("phone", "123"),
					cardContact("email", "lin@example.test"),
					cardContact("email", " "),
				],
			});
			next.person.reading = "リン";
			next.person.nickname = "Lin";
			const id = await newCard();
			const preview = await previewConfirm(ctx, id, {
				draft: next,
				personId,
				isSelf: false,
				autoLink: false,
			});
			expect(preview.changes.filter((c) => c.kind === "contact_filled")).toHaveLength(3);
			expect(preview.changes.filter((c) => c.kind === "contact_added").map((c) => c.value)).toEqual(
				[`${line} #22`],
			);
			await confirmCard(ctx, id, request(next, { personId }), "owner");
			expect(await detail(personId)).toMatchObject({
				reading: "リン",
				nickname: "Lin",
				contacts: [
					{ value: "公園路1號", valueLatin: "1 Park Rd" },
					{ extension: "21", label: "Reception" },
					{ value: "123" },
					{ value: "lin@example.test" },
					{ extension: "22" },
				],
			});
		});

		it("links each role once, skips empty blocks and fills missing organisation and department scripts", async () => {
			const { personId, identityIds } = await confirmFirst();
			const [company, association] = (await detail(personId)).identities;
			expect.assert(company?.organization && association?.organization);
			const next = draft({}, [
				draftIdentity({}, [{}], { contacts: [cardContact("email", " ")] }),
				draftIdentity(company.organization.name, [], {
					identityId: company.id,
					department: { local: "", latin: "Chair's Office" },
				}),
				draftIdentity({ latin: "Industry Association" }, [], {
					organizationId: association.organization.id,
				}),
				draftIdentity(company.organization.name, []),
			]);
			const id = await newCard();
			const preview = await previewConfirm(ctx, id, {
				draft: next,
				personId,
				autoLink: true,
				isSelf: false,
			});
			expect(preview.draft.identities.map((i) => i.identityId)).toEqual([
				null,
				...identityIds,
				null,
			]);
			expect(preview.changes.map((c) => c.kind)).toEqual([
				"identity_matched",
				"department_filled",
				"identity_matched",
				"organization_name_filled",
				"identity_added",
			]);
			expect(preview.questions).toEqual([]);
			await confirmCard(ctx, id, request(preview.draft, { personId }), "owner");
			const roles = (await detail(personId)).identities;
			expect(roles).toHaveLength(3);
			expect(roles[0]?.department).toEqual({ local: "董事長室", latin: "Chair's Office" });
			expect(roles[1]?.organization?.name).toEqual({
				local: "台灣範例產業協會",
				latin: "Industry Association",
			});
		});

		it("keeps tag attribution and an unanswered field after the draft row is removed", async () => {
			const { personId } = await confirmFirst();
			const id = await newCard();
			const tag = { category: "industry" as const, name: "光學" };
			await ctx.db
				.updateTable("card")
				.set({ extraction_json: JSON.stringify({ ...emptyExtraction(), suggestedTags: [tag] }) })
				.where("id", "=", id)
				.execute();
			const next = draft({}, [], {
				tags: [tag, tag, ...wangFirstCard().tags],
				uncertain: [{ path: "identities[0].titles[0].latin", reason: "blurred" }],
			});
			await confirmCard(ctx, id, request(next, { personId }), "owner");
			const edit = await snapshotPersonEdit(ctx.db, personId);
			expect(edit?.tags.filter((t) => t.name === tag.name)).toEqual([{ ...tag, source: "ai" }]);
			expect(edit?.tags).toHaveLength(3);
			expect(await openItems()).toMatchObject([
				{ kind: "field_uncertain", payload: { fields: [{ value: "", reason: "blurred" }] } },
			]);
		});

		it.each(["card_is_newer", "keep_all"] as const)(
			"applies %s to a changed department and title at confirmation",
			async (historyDecision) => {
				const { personId, identityIds } = await confirmFirst();
				const next = draft({}, [
					draftIdentity({}, [{ local: "顧問" }], {
						identityId: identityIds[0] ?? null,
						department: { local: "顧問室", latin: "" },
						historyDecision,
					}),
				]);
				const result = await confirmCard(
					ctx,
					await newCard(),
					request(next, { personId }),
					"owner",
				);
				expect(result.reviewItemIds).toEqual([]);
				const company = (await detail(personId)).identities[0];
				expect(company?.department.local).toBe(
					historyDecision === "keep_all" ? "董事長室" : "顧問室",
				);
				expect(company?.titles.map((t) => t.isCurrent)).toEqual(
					historyDecision === "keep_all" ? [true, true, true] : [false, false, true],
				);
			},
		);

		it.each(["card_is_older", "keep_all", "removed"] as const)(
			"settles a deferred title question when the choice is %s",
			async (choice) => {
				const { personId, identityIds } = await confirmFirst();
				const next = draft({}, [
					draftIdentity({}, [{ local: "顧問" }], { identityId: identityIds[0] ?? null }),
				]);
				const { reviewItemIds } = await confirmCard(
					ctx,
					await newCard(),
					request(next, { personId }),
					"owner",
				);
				if (choice === "removed") {
					const edit = await snapshotPersonEdit(ctx.db, personId);
					expect.assert(edit);
					edit.identities.shift();
					await savePerson(ctx, personId, { edit, baseUpdatedAt: null }, "owner");
				}
				await resolveTitleHistory(
					ctx,
					reviewItemIds[0] ?? "",
					choice === "removed" ? "card_is_newer" : choice,
					"owner",
				);
				expect(await openItems()).toEqual([]);
				const roles = (await detail(personId)).identities;
				if (choice === "removed") expect(roles.map((r) => r.id)).toEqual([identityIds[1]]);
				else
					expect(roles[0]?.titles.map((t) => t.isCurrent)).toEqual([
						true,
						true,
						choice === "keep_all",
					]);
			},
		);

		it("dismisses a title question with no remaining person link", async () => {
			const cardId = await newCard();
			const identityId = newId();
			const itemId = await openReviewItem(ctx.db, ctx.now().toISOString(), {
				kind: "title_history",
				subjectKey: reviewSubject.titleHistory(cardId, identityId),
				cardId,
				payload: {
					identityId,
					organization: { local: "範例科技", latin: "" },
					department: null,
					notOnCard: [],
					added: [{ id: newId(), title: { local: "顧問", latin: "" } }],
					cardReceivedDate: null,
					otherCardsLatestDate: null,
				},
			});
			expect.assert(itemId);
			await resolveTitleHistory(ctx, itemId, "card_is_older", "owner");
			const dismissed = await listReviewItems(ctx.db, { status: "dismissed", limit: 10 });
			expect(dismissed.items).toMatchObject([{ id: itemId, cardId }]);
			expect((await getCardDetail(ctx.db, cardId)).person).toBeNull();
		});

		it("rejects duplicate role choices and self-introductions, then records a different introducer", async () => {
			const { personId, identityIds } = await confirmFirst();
			const id = await newCard();
			const role = draftIdentity({}, [], { identityId: identityIds[0] ?? null });
			await expect(
				confirmCard(ctx, id, request(draft({}, [role, role]), { personId }), "owner"),
			).rejects.toMatchObject({
				code: "bad_request",
				message: expect.stringContaining("same stored role"),
			});
			const introduced = request(draft({ latin: "Lin" }, []), {
				personId,
				relationship: relationship({ introducerPersonId: personId }),
			});
			await expect(confirmCard(ctx, id, introduced, "owner")).rejects.toMatchObject({
				code: "bad_request",
				message: expect.stringContaining("own introducer"),
			});
			const result = await confirmCard(ctx, id, { ...introduced, personId: null }, "owner");
			expect(result.created).toBe(true);
			expect((await detail(personId)).cards).toHaveLength(1);
			expect((await getCardDetail(ctx.db, id)).introducer?.id).toBe(personId);
		});

		it("reports missing cards and people, merged targets and archived cards before saving", async () => {
			const { personId } = await confirmFirst();
			const other = await confirmFirst();
			await mergePeople(ctx, personId, other.personId, "owner");
			const id = await newCard();
			const preview = { draft: wangFirstCard(), personId, isSelf: false, autoLink: true };
			await expect(previewConfirm(ctx, newId(), preview)).rejects.toMatchObject({
				code: "not_found",
				message: "Card not found",
			});
			await expect(
				previewConfirm(ctx, id, { ...preview, personId: newId() }),
			).rejects.toMatchObject({ code: "not_found", message: "Person not found" });
			await expect(
				previewConfirm(ctx, id, { ...preview, personId: other.personId }),
			).rejects.toMatchObject({ code: "conflict" });
			await archiveCard(ctx, id, "owner");
			await expect(confirmCard(ctx, id, request(wangFirstCard()), "owner")).rejects.toMatchObject({
				code: "conflict",
				message: expect.stringContaining("archived"),
			});
		});

		it("keeps added details on detach but releases the selected portrait and avatar", async () => {
			const cardId = await newCard();
			const photoId = await insertPhoto(ctx, { cardId, shade: 82 });
			const faceId = await insertFace(ctx, embedding({ 3: 1 }), { photoId });
			const { personId } = await confirmCard(
				ctx,
				cardId,
				request(wangFirstCard(), { faceIds: [faceId] }),
				"owner",
			);
			await setAvatar(ctx, personId, faceId, "owner");
			const before = await detail(personId);
			expect(before.avatarFaceId).toBe(faceId);
			await detachCard(ctx, cardId, { removeAdded: false }, "owner");
			const after = await detail(personId);
			expect(after).toMatchObject({
				avatarFaceId: null,
				faces: [],
				cards: [],
				contacts: before.contacts,
			});
			expect(after.identities.map((i) => i.titles)).toEqual(before.identities.map((i) => i.titles));
			await expect(detachCard(ctx, cardId, { removeAdded: false }, "owner")).rejects.toMatchObject({
				code: "conflict",
			});
		});
	});
});
