import { afterEach, describe, expect, it } from "vitest";
import { cardContact, draft, draftIdentity, relationship } from "../../../test/helpers/drafts.ts";
import { renderTestCard } from "../../../test/helpers/images.ts";
import { type RecordingLlm, recordingLlm } from "../../../test/helpers/llm.ts";
import {
	contact,
	identity,
	ouyang,
	PRIVATE,
	person,
	wangDaming,
} from "../../../test/helpers/people.ts";
import { createTestRuntime, type TestRuntime } from "../../../test/helpers/runtime.ts";
import { MOCK_API_KEY } from "../../../tools/mock-upstream/server.ts";
import { held, rejection, useMockUpstream } from "../../../tools/mock-upstream/testkit.ts";
import type { ServerEvent } from "../../shared/api.ts";
import type { ConfirmRequest } from "../../shared/confirm.ts";
import type { PersonEdit } from "../../shared/edit.ts";
import type { CardDraft } from "../../shared/extraction.ts";
import type { StructuredLLM } from "../ai/types.ts";
import type { AppContext } from "../context.ts";
import type { Logger } from "../log.ts";
import { createCard } from "./cards.ts";
import { confirmCard } from "./confirm.ts";
import { archivePerson, deletePerson } from "./lifecycle.ts";
import { mergePeople, undoMergePeople } from "./merge.ts";
import { getPerson, savePerson } from "./people.ts";
import { type CardWork, createCardWork } from "./pipeline.ts";
import { askReviewItem, listReviewItems, reviewQuerySchema } from "./review.ts";
import { answerReviewItem } from "./review-actions.ts";
import { saveAiSettings, writeSetting } from "./settings.ts";
import {
	clearFailedTagSuggestions,
	queueTagSuggestions,
	suggestTagsForPerson,
	TAG_JOBS,
	tagJobKey,
	tagProfileOf,
	tagSuggestionStatus,
} from "./tag-suggest.ts";
import { bulkTag, createTag, listTags } from "./tags.ts";

const suggested = (...tags: Array<[string, string]>) => ({
	tags: tags.map(([category, name]) => ({ category, name })),
});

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

describe("suggesting tags for someone already stored", () => {
	let runtime: TestRuntime | undefined;
	let ctx: AppContext;
	let events: ServerEvent[] = [];
	const logged: Array<{ message: string; fields: Record<string, unknown> }> = [];

	const log: Logger = {
		debug() {},
		info(message, fields = {}) {
			logged.push({ message, fields });
		},
		warn() {},
		error() {},
	};

	async function open(env: Record<string, string> = {}) {
		logged.length = 0;
		events = [];
		runtime = await createTestRuntime(env, { log });
		ctx = runtime.ctx;
		ctx.events.subscribe((event) => events.push(event));
	}

	afterEach(async () => {
		await runtime?.dispose();
		runtime = undefined;
	});

	const add = async (edit: PersonEdit) =>
		(await savePerson(ctx, null, { edit, baseUpdatedAt: null }, "owner")).id;
	const questions = async (status: "open" | "resolved" | "dismissed" = "open") =>
		(await listReviewItems(ctx.db, reviewQuerySchema.parse({ status }))).items;
	const tagsOf = async (id: string) =>
		(await getPerson(ctx.db, id)).tags.map((tag) => `${tag.category}:${tag.name}:${tag.source}`);
	const confirm = async (cardDraft: CardDraft, personId: string | null = null) =>
		confirmCard(
			ctx,
			(await createCard(ctx, { front: await renderTestCard() })).id,
			request(cardDraft, { personId }),
			"owner",
		);
	/** A provider that lets the owner do something before it answers. */
	const slow = (meanwhile: () => Promise<unknown>, value: unknown): StructuredLLM => ({
		...recordingLlm(value),
		async generate() {
			await meanwhile();
			return { value, model: "slow-model", usage: { inputTokens: 1, outputTokens: 1 } };
		},
	});

	it("tells the provider about the person's work and nothing of who they are", async () => {
		await open();
		await createTag(ctx, { name: "海洋工程", category: "industry" }, "owner");
		await createTag(ctx, { name: "尾牙名單", category: "custom" }, "owner");
		const id = await add({
			...ouyang(),
			contacts: [
				...ouyang().contacts,
				// Typed in by hand and filed under no role: this may be where she lives.
				contact("address", "高雄市左營區自由路1號", { label: "住家" }),
			],
			tags: [
				{ name: "客戶", category: "relationship", source: "user" },
				{ name: "港都幫", category: "custom", source: "user" },
				{ name: "高雄", category: "region", source: "user" },
			],
		});
		const llm = recordingLlm(suggested());
		await suggestTagsForPerson(ctx, id, { llm });

		expect(llm.requests).toHaveLength(1);
		const sent = llm.sent();
		for (const field of [
			"organization",
			"organizationLatin",
			"department",
			"departmentLatin",
			"title",
			"titleLatin",
			"address",
			"addressLatin",
		] as const) {
			expect(sent, field).toContain(PRIVATE[field]);
		}
		for (const field of [
			"nameLocal",
			"nameLatin",
			"reading",
			"nickname",
			"roleNote",
			"office",
			"mobile",
			"email",
			"note",
			"followupNote",
		] as const) {
			expect(sent, field).not.toContain(PRIVATE[field]);
		}
		for (const kept of ["左營區", "住家", "客戶", "港都幫", "尾牙名單", "歐陽", "Ouyang"]) {
			expect(sent, kept).not.toContain(kept);
		}
		// The owner's tags of the four kinds are offered, and hers of those kinds are named.
		expect(sent).toContain("industry: 海洋工程");
		expect(sent).toContain("The contact already carries, as kind: name\nregion: 高雄\n");
		expect(llm.requests[0]?.images).toEqual([]);
	});

	it("says what the person does now, where, and what their cards print", async () => {
		await open();
		const first = await confirm(
			draft(
				{ local: "林雅婷" },
				[
					draftIdentity({ local: "舊東家股份有限公司" }, [{ local: "專員" }], {
						isPrimary: true,
						contacts: [cardContact("address", "台中市西屯區舊路1號")],
					}),
				],
				{ otherText: ["舊東家的服務項目"] },
			),
		);
		const second = await confirm(
			draft(
				{ local: "林雅婷" },
				[
					draftIdentity(
						{ local: "新創生醫股份有限公司", latin: "Newgen Biomedical Inc." },
						[{ local: "研發經理", latin: "R&D Manager" }, { local: "發言人" }],
						{ department: { local: "研發處", latin: "" } },
					),
					draftIdentity({ local: "台灣生醫產業協會" }, [{ local: "理事" }], {
						organizationKind: "association",
						contacts: [cardContact("address", "新竹市東區生醫路2號")],
					}),
				],
				{
					// Printed once on a card with two organisations: it belongs to the person.
					sharedContacts: [cardContact("address", "", { valueLatin: "No. 3, Park Rd., Hsinchu" })],
					otherText: ["醫療器材研發", "ISO 13485"],
				},
			),
			first.personId,
		);
		const id = second.personId;
		const roles = (await getPerson(ctx.db, id)).identities;
		const roleAt = (organization: string): string => {
			const role = roles.find((identity) => identity.organization?.name.local === organization);
			if (role === undefined) throw new Error(`the cards made no role at ${organization}`);
			return role.id;
		};
		const [oldRole, newRole, association] = [
			roleAt("舊東家股份有限公司"),
			roleAt("新創生醫股份有限公司"),
			roleAt("台灣生醫產業協會"),
		];
		const profile = async () => tagProfileOf(ctx.db, await getPerson(ctx.db, id));
		const set = async (table: "identity" | "identity_title" | "contact_point", values: object) =>
			ctx.db.updateTable(table).set(values);

		// She left the old company, gave up one title at the new one, and one address is out of use.
		await (await set("identity", { is_current: 0 })).where("id", "=", oldRole).execute();
		await (await set("identity_title", { is_current: 0 }))
			.where("identity_id", "=", newRole)
			.where("title_local", "=", "發言人")
			.execute();
		await (await set("contact_point", { status: "retired" }))
			.where("identity_id", "=", association)
			.execute();

		expect(await profile()).toEqual({
			roles: [
				{
					organization: { local: "新創生醫股份有限公司", latin: "Newgen Biomedical Inc." },
					organizationKind: "company",
					department: { local: "研發處", latin: "" },
					titles: [{ local: "研發經理", latin: "R&D Manager" }],
					current: true,
				},
				{
					organization: { local: "台灣生醫產業協會", latin: "" },
					organizationKind: "association",
					department: { local: "", latin: "" },
					titles: [{ local: "理事", latin: "" }],
					current: true,
				},
			],
			addresses: [{ local: "", latin: "No. 3, Park Rd., Hsinchu" }],
			otherText: ["醫療器材研發", "ISO 13485"],
		});

		// With no role held any more, the ones she left say what she did, with all their titles.
		await (await set("identity", { is_current: 0 })).where("person_id", "=", id).execute();
		const former = await profile();
		expect(former.roles.map((role) => [role.organization.local, role.current])).toEqual(
			expect.arrayContaining([
				["舊東家股份有限公司", false],
				["新創生醫股份有限公司", false],
				["台灣生醫產業協會", false],
			]),
		);
		expect(former.roles).toHaveLength(3);
		expect(
			former.roles.find((role) => role.organization.local === "新創生醫股份有限公司")?.titles,
		).toEqual([
			{ local: "研發經理", latin: "R&D Manager" },
			{ local: "發言人", latin: "" },
		]);
		expect(former.addresses).toEqual(
			expect.arrayContaining([
				{ local: "台中市西屯區舊路1號", latin: "" },
				{ local: "", latin: "No. 3, Park Rd., Hsinchu" },
			]),
		);
		expect(former.addresses).toHaveLength(2);
		expect([...former.otherText].sort()).toEqual(
			["舊東家的服務項目", "醫療器材研發", "ISO 13485"].sort(),
		);
	});

	it("leaves out the text of a card that was taken off the person", async () => {
		await open();
		const result = await confirm(
			draft({ local: "林雅婷" }, [draftIdentity({ local: "新創生醫股份有限公司" }, [])], {
				otherText: ["醫療器材研發"],
			}),
		);
		const profile = async () => tagProfileOf(ctx.db, await getPerson(ctx.db, result.personId));
		expect((await profile()).otherText).toEqual(["醫療器材研發"]);
		await ctx.db
			.updateTable("card")
			.set({ status: "archived" })
			.where("id", "=", result.cardId)
			.execute();
		expect((await profile()).otherText).toEqual([]);
	});

	it("puts the suggestions to the owner as one question and adds nothing by itself", async () => {
		await open();
		const id = await add(wangDaming());
		const llm = recordingLlm(suggested(["function", "經營管理"], ["region", "台北"]));

		const outcome = await suggestTagsForPerson(ctx, id, { llm });

		const open1 = await questions();
		expect(open1).toHaveLength(1);
		expect(open1[0]).toMatchObject({
			kind: "tag_suggestion",
			status: "open",
			personId: id,
			cardId: null,
			payload: {
				tags: [
					{ name: "經營管理", category: "function" },
					{ name: "台北", category: "region" },
				],
			},
		});
		expect(outcome).toEqual({
			personId: id,
			reviewItemId: open1[0]?.id,
			tags: [
				{ name: "經營管理", category: "function" },
				{ name: "台北", category: "region" },
			],
		});
		expect(await tagsOf(id)).toEqual(["industry:半導體:ai", "relationship:客戶:user"]);
		expect(events).toContainEqual({ type: "review" });
		expect(logged).toContainEqual({
			message: "tags were suggested for a person",
			fields: {
				personId: id,
				model: "recorded-model",
				inputTokens: 120,
				outputTokens: 40,
				suggested: 2,
			},
		});
	});

	it("adds the tags the owner accepts, marked as the AI's", async () => {
		await open();
		const id = await add(wangDaming());
		const { reviewItemId } = await suggestTagsForPerson(ctx, id, {
			llm: recordingLlm(suggested(["function", "經營管理"], ["region", "台北"])),
		});
		if (reviewItemId === null) throw new Error("no question was asked");

		await answerReviewItem(
			ctx,
			reviewItemId,
			{ action: "accept_tags", tags: [{ name: "台北", category: "region" }] },
			"owner",
		);

		expect(await tagsOf(id)).toEqual([
			"industry:半導體:ai",
			"region:台北:ai",
			"relationship:客戶:user",
		]);
		expect(await questions()).toEqual([]);

		// Asked again, what she carries by now is not suggested, and the question comes back.
		const again = await suggestTagsForPerson(ctx, id, {
			llm: recordingLlm(suggested(["region", "台北"], ["function", "經營管理"])),
		});
		expect(again).toEqual({
			personId: id,
			reviewItemId,
			tags: [{ name: "經營管理", category: "function" }],
		});
		expect((await questions()).map((item) => item.id)).toEqual([reviewItemId]);
	});

	it("replaces what the question said when asked again, also after the owner waved it away", async () => {
		await open();
		const id = await add(wangDaming());
		const ask = (...tags: Array<[string, string]>) =>
			suggestTagsForPerson(ctx, id, { llm: recordingLlm(suggested(...tags)) });
		const first = await ask(["function", "經營管理"]);
		const second = await ask(["region", "台北"]);
		expect(second.reviewItemId).toBe(first.reviewItemId);
		expect((await questions()).map((item) => item.payload)).toEqual([
			{ tags: [{ name: "台北", category: "region" }] },
		]);

		if (first.reviewItemId === null) throw new Error("no question was asked");
		await answerReviewItem(ctx, first.reviewItemId, { action: "dismiss" }, "owner");
		expect(await questions()).toEqual([]);
		const third = await ask(["expertise", "無塵室"]);
		expect(third.reviewItemId).toBe(first.reviewItemId);
		expect((await questions()).map((item) => item.payload)).toEqual([
			{ tags: [{ name: "無塵室", category: "expertise" }] },
		]);
	});

	it("takes the question away when there is nothing left to suggest", async () => {
		await open();
		const id = await add(wangDaming());
		const asked = await suggestTagsForPerson(ctx, id, {
			llm: recordingLlm(suggested(["region", "台北"])),
		});
		events.length = 0;

		// 半導體 is a tag he carries already.
		const nothing = await suggestTagsForPerson(ctx, id, {
			llm: recordingLlm(suggested(["industry", "半導體"])),
		});

		expect(nothing).toEqual({ personId: id, reviewItemId: null, tags: [] });
		expect(await questions()).toEqual([]);
		const [closed] = await questions("dismissed");
		expect(closed?.id).toBe(asked.reviewItemId);
		const row = await ctx.db
			.selectFrom("review_item")
			.select("resolution_json")
			.where("id", "=", closed?.id ?? "")
			.executeTakeFirstOrThrow();
		expect(JSON.parse(row.resolution_json ?? "null")).toEqual({ reason: "nothing_to_suggest" });
		expect(events).toEqual([{ type: "review" }]);

		// With no question open, nothing changed and nobody is told.
		events.length = 0;
		await suggestTagsForPerson(ctx, id, { llm: recordingLlm(suggested()) });
		expect(events).toEqual([]);
		expect(await questions("dismissed")).toHaveLength(1);
	});

	it("leaves the other questions about the person alone, whatever the answer", async () => {
		await open();
		const id = await add(wangDaming());
		const twin = await add(person({ local: "王大明" }));
		const { id: other } = await askReviewItem(ctx.db, ctx.now().toISOString(), {
			kind: "duplicate_person",
			subjectKey: "pair:test",
			personId: id,
			payload: { scope: "pair", personIds: [id, twin], reasons: ["name"], faceSimilarity: null },
		});
		const openIds = async () => (await questions()).map((item) => item.id).sort();

		const asked = await suggestTagsForPerson(ctx, id, {
			llm: recordingLlm(suggested(["region", "台北"])),
		});
		expect(await openIds()).toEqual([other, asked.reviewItemId].sort());

		await suggestTagsForPerson(ctx, id, { llm: recordingLlm(suggested()) });
		expect(await openIds()).toEqual([other]);
		expect((await questions("dismissed")).map((item) => item.id)).toEqual([asked.reviewItemId]);
	});

	it("asks nothing of the provider about someone with no work on record", async () => {
		await open();
		const id = await add(
			person({ local: "陳小華" }, { contacts: [contact("mobile", "0912-000-111")], note: "鄰居" }),
		);
		const llm = recordingLlm(suggested(["industry", "半導體"]));
		expect(await suggestTagsForPerson(ctx, id, { llm })).toEqual({
			personId: id,
			reviewItemId: null,
			tags: [],
		});
		expect(llm.requests).toHaveLength(0);
		expect(await questions()).toEqual([]);
		expect(logged.at(-1)?.fields).toMatchObject({ model: null, inputTokens: 0, suggested: 0 });
	});

	it("offers the owner's tags most used first, and suggests in the owner's own words", async () => {
		await open();
		await createTag(ctx, { name: "金融", category: "industry" }, "owner");
		await createTag(ctx, { name: "台北", category: "region" }, "owner");
		const id = await add(wangDaming());
		const other = await add(
			person({ local: "林小美" }, { identities: [identity({ local: "範例銀行" }, [])] }),
		);
		await bulkTag(ctx, [id, other], { name: "台北", category: "region" }, "add", "owner");

		const llm = recordingLlm(suggested(["industry", " 金 融 "], ["industry", "Taipei"]));
		const outcome = await suggestTagsForPerson(ctx, other, { llm });

		// 台北 is on two people, 半導體 on one, 金融 on nobody. The tag list itself goes by kind.
		expect((await listTags(ctx.db)).map((tag) => tag.name)).toEqual([
			"半導體",
			"金融",
			"台北",
			"客戶",
		]);
		expect(llm.requests[0]?.prompt).toContain(
			"The user's tags, one per line, as kind: name\nregion: 台北\nindustry: 半導體\nindustry: 金融\n",
		);
		expect(llm.requests[0]?.prompt).toContain("Write a new tag in Traditional Chinese (繁體中文).");
		expect(outcome.tags).toEqual([
			{ name: "金融", category: "industry" },
			{ name: "Taipei", category: "industry" },
		]);

		await writeSetting(ctx.db, ctx.now().toISOString(), "preferences", {
			showLocalNumbers: false,
			defaultRegion: "TW",
			language: "en",
		});
		await suggestTagsForPerson(ctx, other, { llm });
		expect(llm.requests[1]?.prompt).toContain("Write a new tag in English.");
	});

	it("leaves out a tag the owner gave while the provider was thinking", async () => {
		await open();
		const id = await add(wangDaming());
		const give = (name: string) => () =>
			bulkTag(ctx, [id], { name, category: "region" }, "add", "owner");

		const partly = await suggestTagsForPerson(ctx, id, {
			llm: slow(give("台北"), suggested(["region", "台北"], ["function", "經營管理"])),
		});
		expect(partly.tags).toEqual([{ name: "經營管理", category: "function" }]);
		expect((await questions()).map((item) => item.payload)).toEqual([
			{ tags: [{ name: "經營管理", category: "function" }] },
		]);

		// All of it given meanwhile: the question that was open has nothing left to ask.
		const none = await suggestTagsForPerson(ctx, id, {
			llm: slow(give("新竹"), suggested(["region", "新竹"])),
		});
		expect(none).toEqual({ personId: id, reviewItemId: null, tags: [] });
		expect(await questions()).toEqual([]);
	});

	it("asks nothing about someone archived or merged while the provider was thinking", async () => {
		await open();
		const archived = await add(wangDaming());
		const merged = await add(wangDaming());
		const kept = await add(person({ local: "王大明" }));
		const answer = suggested(["region", "台北"]);

		expect(
			await suggestTagsForPerson(ctx, archived, {
				llm: slow(() => archivePerson(ctx, archived, "owner"), answer),
			}),
		).toEqual({ personId: archived, reviewItemId: null, tags: [] });
		events.length = 0;
		expect(
			await suggestTagsForPerson(ctx, merged, {
				llm: slow(() => mergePeople(ctx, kept, merged, "owner"), answer),
			}),
		).toEqual({ personId: merged, reviewItemId: null, tags: [] });

		expect(await questions()).toEqual([]);
		expect(events.filter((event) => event.type === "review")).toEqual([]);
	});

	it("answers for the person a merged record became, and keeps one question for them", async () => {
		await open();
		const kept = await add(wangDaming());
		const merged = await add(
			person({ local: "王大明" }, { identities: [identity({ local: "範例創投" }, [])] }),
		);
		const early = await suggestTagsForPerson(ctx, merged, {
			llm: recordingLlm(suggested(["industry", "創投"])),
		});
		await mergePeople(ctx, kept, merged, "owner");
		// The question came over with the record.
		expect((await questions()).map((item) => [item.id, item.personId])).toEqual([
			[early.reviewItemId, kept],
		]);

		const llm = recordingLlm(suggested(["industry", "創投"], ["region", "台北"]));
		const outcome = await suggestTagsForPerson(ctx, merged, { llm });

		expect(outcome.personId).toBe(kept);
		// Both of his roles were looked at, so the older question has nothing more to say.
		expect(llm.sent()).toContain("範例創投");
		expect(llm.sent()).toContain("範例科技股份有限公司");
		const open1 = await questions();
		expect(open1.map((item) => [item.id, item.personId])).toEqual([[outcome.reviewItemId, kept]]);
		expect(outcome.reviewItemId).not.toBe(early.reviewItemId);
		const row = await ctx.db
			.selectFrom("review_item")
			.select(["status", "resolution_json"])
			.where("id", "=", early.reviewItemId ?? "")
			.executeTakeFirstOrThrow();
		expect(row.status).toBe("dismissed");
		expect(JSON.parse(row.resolution_json ?? "null")).toEqual({ reason: "superseded" });

		// Somebody else's question is nobody's business here.
		const stranger = await add(
			person({ local: "林小美" }, { identities: [identity({ local: "範例銀行" }, [])] }),
		);
		const theirs = await suggestTagsForPerson(ctx, stranger, {
			llm: recordingLlm(suggested(["industry", "金融"])),
		});
		await suggestTagsForPerson(ctx, kept, { llm: recordingLlm(suggested(["region", "新竹"])) });
		await suggestTagsForPerson(ctx, kept, { llm: recordingLlm(suggested()) });
		expect((await questions()).map((item) => item.id)).toEqual([theirs.reviewItemId]);
	});

	it("takes away a question that came over with a merged record when nothing is left to suggest", async () => {
		await open();
		const kept = await add(wangDaming());
		const merged = await add(
			person({ local: "王大明" }, { identities: [identity({ local: "範例創投" }, [])] }),
		);
		await suggestTagsForPerson(ctx, merged, {
			llm: recordingLlm(suggested(["industry", "創投"])),
		});
		await mergePeople(ctx, kept, merged, "owner");
		expect(await questions()).toHaveLength(1);

		await suggestTagsForPerson(ctx, kept, { llm: recordingLlm(suggested()) });
		expect(await questions()).toEqual([]);
	});

	it("is refused for someone archived or unknown, and without a provider", async () => {
		await open();
		const id = await add(wangDaming());
		const llm: RecordingLlm = recordingLlm(suggested(["region", "台北"]));

		expect(await rejection(suggestTagsForPerson(ctx, id))).toMatchObject({
			code: "not_configured",
			details: { feature: "tag_suggestions" },
		});
		expect(await rejection(suggestTagsForPerson(ctx, "no-such-person", { llm }))).toMatchObject({
			code: "not_found",
		});
		await archivePerson(ctx, id, "owner");
		expect(await rejection(suggestTagsForPerson(ctx, id, { llm }))).toMatchObject({
			code: "conflict",
		});
		expect(llm.requests).toHaveLength(0);
		expect(await questions()).toEqual([]);
	});

	it("passes the caller's signal on to the provider", async () => {
		await open();
		const id = await add(wangDaming());
		const llm = recordingLlm(suggested());
		const controller = new AbortController();
		await suggestTagsForPerson(ctx, id, { llm, signal: controller.signal });
		expect(llm.requests[0]?.signal).toBe(controller.signal);
		controller.abort(new Error("stopped"));
		expect(
			await rejection(suggestTagsForPerson(ctx, id, { llm, signal: controller.signal })),
		).toMatchObject({ message: "stopped" });
	});
});

describe("suggesting tags in the background", () => {
	const mock = useMockUpstream();
	let runtime: TestRuntime | undefined;
	let ctx: AppContext;
	let work: CardWork | undefined;
	let events: ServerEvent[] = [];

	const aiEnv = () => ({
		MYNETWORK_AI_PROVIDER: "openai-compatible",
		MYNETWORK_AI_MODEL: "mock-gpt-small",
		MYNETWORK_AI_API_KEY: MOCK_API_KEY,
		MYNETWORK_AI_BASE_URL: mock().url,
	});

	/** Jobs wait until the test lets them run with `work.idle()`. */
	async function open(env: Record<string, string> = aiEnv()): Promise<CardWork> {
		events = [];
		runtime = await createTestRuntime(env);
		ctx = runtime.ctx;
		ctx.events.subscribe((event) => events.push(event));
		work = createCardWork(ctx, { retryDelayMs: () => 0, pollMs: 60_000 });
		return work;
	}

	afterEach(async () => {
		await work?.stop();
		await runtime?.dispose();
		work = undefined;
		runtime = undefined;
	});

	const add = async (edit: PersonEdit = wangDaming()) =>
		(await savePerson(ctx, null, { edit, baseUpdatedAt: null }, "owner")).id;
	const jobs = async () =>
		(
			await ctx.db
				.selectFrom("job")
				.select(["kind", "status", "attempts", "payload_json", "result_json", "dedupe_key"])
				.orderBy("id")
				.execute()
		).map((job) => ({
			kind: job.kind,
			status: job.status,
			attempts: job.attempts,
			payload: JSON.parse(job.payload_json) as unknown,
			result: job.result_json === null ? null : (JSON.parse(job.result_json) as unknown),
			key: job.dedupe_key,
		}));
	const questions = async () =>
		(await listReviewItems(ctx.db, reviewQuerySchema.parse({ status: "open" }))).items;

	it("queues one request per person, once, and leaves out who is archived", async () => {
		await open();
		const [first, second, archived] = [await add(), await add(), await add()];
		await archivePerson(ctx, archived, "owner");

		expect(await queueTagSuggestions(ctx, [first, second, first, archived])).toEqual({
			queued: 2,
			alreadyQueued: 0,
			skipped: 1,
		});
		expect(await jobs()).toEqual([
			{
				kind: TAG_JOBS.suggest,
				status: "queued",
				attempts: 0,
				payload: { personId: first },
				result: null,
				key: tagJobKey(first),
			},
			{
				kind: "tags.suggest",
				status: "queued",
				attempts: 0,
				payload: { personId: second },
				result: null,
				key: `tags.suggest:${second}`,
			},
		]);
		expect(events).toEqual([{ type: "job" }]);
		expect(await tagSuggestionStatus(ctx.db)).toEqual({ waiting: 2, failedCount: 0, failed: [] });

		events.length = 0;
		expect(await queueTagSuggestions(ctx, [second, archived])).toEqual({
			queued: 0,
			alreadyQueued: 1,
			skipped: 1,
		});
		expect(await jobs()).toHaveLength(2);
		// Nothing new waits, so no worker is woken.
		expect(events).toEqual([]);
	});

	it("queues nobody when one of the people does not exist, or there is no provider", async () => {
		await open();
		const id = await add();
		expect(await rejection(queueTagSuggestions(ctx, [id, "no-such-person"]))).toMatchObject({
			code: "not_found",
		});
		expect(await jobs()).toEqual([]);

		await runtime?.dispose();
		await open({});
		const other = await add();
		expect(await rejection(queueTagSuggestions(ctx, [other]))).toMatchObject({
			code: "not_configured",
			details: { feature: "tag_suggestions" },
		});
		expect(await jobs()).toEqual([]);
		expect(events).toEqual([]);
	});

	it("asks the provider once per person and leaves a question for each", async () => {
		const running = await open();
		const [first, second] = [await add(), await add(ouyang())];
		mock().control.enqueue(
			{ value: suggested(["region", "台北"]) },
			{ value: suggested(["industry", "海洋工程"], ["region", "高雄"]) },
		);
		await queueTagSuggestions(ctx, [first]);
		await running.start();
		await running.idle();
		await queueTagSuggestions(ctx, [second]);
		await running.idle();

		expect(mock().control.requests).toHaveLength(2);
		for (const sent of mock().control.requests) {
			expect(sent).toMatchObject({
				provider: "openai-compatible",
				model: "mock-gpt-small",
				schemaName: "contact_tags",
				imageCount: 0,
				responseStatus: 200,
			});
		}
		expect((await jobs()).map((job) => [job.status, job.attempts, job.result])).toEqual([
			["done", 1, { suggested: 1 }],
			["done", 1, { suggested: 2 }],
		]);
		expect((await questions()).map((item) => [item.personId, item.payload]).sort()).toEqual(
			[
				[first, { tags: [{ name: "台北", category: "region" }] }],
				[
					second,
					{
						tags: [
							{ name: "海洋工程", category: "industry" },
							{ name: "高雄", category: "region" },
						],
					},
				],
			].sort(),
		);
		expect(await tagSuggestionStatus(ctx.db)).toEqual({ waiting: 0, failedCount: 0, failed: [] });

		// Done with, the same person can be asked about again.
		expect(await queueTagSuggestions(ctx, [first])).toMatchObject({ queued: 1, alreadyQueued: 0 });
	});

	it("drops the request for someone erased or archived while they waited", async () => {
		const running = await open();
		const [erased, archived, merged, kept] = [await add(), await add(), await add(), await add()];
		mock().control.enqueue({ value: suggested(["region", "台北"]) });
		await queueTagSuggestions(ctx, [erased]);
		await running.idle();
		expect(await jobs()).toMatchObject([{ status: "done", key: tagJobKey(erased) }]);
		await queueTagSuggestions(ctx, [erased, archived, merged]);
		const others = (await jobs()).filter((job) => job.key !== tagJobKey(erased));
		await deletePerson(ctx, erased, { deleteCards: true }, "owner");
		expect(await jobs()).toEqual(others);
		expect(await tagSuggestionStatus(ctx.db)).toEqual({ waiting: 2, failedCount: 0, failed: [] });
		await archivePerson(ctx, archived, "owner");
		await mergePeople(ctx, kept, merged, "owner");
		mock().control.enqueue({ value: suggested(["region", "台北"]) });

		await running.start();
		await running.idle();

		expect((await jobs()).map((job) => [job.status, job.result])).toEqual([
			["done", { skipped: "person_archived" }],
			// Merged into someone: the question is asked about the one who was kept.
			["done", { suggested: 1 }],
		]);
		expect(mock().control.requests).toHaveLength(2);
		expect((await questions()).map((item) => item.personId)).toEqual([kept]);
		expect(await tagSuggestionStatus(ctx.db)).toEqual({ waiting: 0, failedCount: 0, failed: [] });
	});

	it.each([
		{ queued: "source", remove: false },
		{ queued: "source", remove: true },
		{ queued: "keeper", remove: true },
	])(
		"discards a late suggestion after undo (queued $queued, deleted source $remove)",
		async ({ queued, remove }) => {
			const running = await open();
			// Exercise the two checks independently. For a request on the source,
			// the keeper's current role is the only one shown before and after undo.
			const source = await add(
				person(
					{ latin: "Orchid Fiction" },
					{
						identities: [
							identity({ latin: "Fictional Orbit" }, [], { isCurrent: queued === "keeper" }),
						],
					},
				),
			);
			const keeper = await add(
				person(
					{ latin: "Quartz Fiction" },
					{
						identities: [identity({ latin: "Fictional Quartz" }, [])],
					},
				),
			);
			const { control } = mock();
			const requested = queued === "source" ? source : keeper;
			await queueTagSuggestions(ctx, [requested]);
			await mergePeople(ctx, keeper, source, "owner");
			control.enqueue({ hold: "merged", value: suggested(["region", "台北"]) });
			await running.start();
			try {
				await held(control, "merged");
				expect(await jobs()).toMatchObject([{ status: "running", key: tagJobKey(requested) }]);
				await undoMergePeople(ctx, source, "owner");
				if (remove) {
					await deletePerson(ctx, source, { deleteCards: false }, "owner");
					expect(JSON.stringify(await jobs())).not.toContain(source);
					expect(await tagSuggestionStatus(ctx.db)).toEqual({
						waiting: queued === "source" ? 0 : 1,
						failedCount: 0,
						failed: [],
					});
				}
			} finally {
				control.release("merged");
				await running.idle();
			}
			expect(await questions()).toEqual([]);
			if (remove && queued === "source")
				expect(await jobs()).toMatchObject([
					{ status: "done", payload: null, key: null, result: "cancelled" },
				]);
		},
	);

	it("tries again after a provider's bad moment", async () => {
		const running = await open();
		const id = await add();
		// Two calls per attempt: the adapter itself tries once more.
		mock().control.enqueue(
			{ status: 503 },
			{ status: 503 },
			{ value: suggested(["region", "台北"]) },
		);
		await queueTagSuggestions(ctx, [id]);
		await running.start();
		await running.idle();

		expect(mock().control.requests.map((sent) => sent.responseStatus)).toEqual([503, 503, 200]);
		expect((await jobs()).map((job) => [job.status, job.attempts])).toEqual([["done", 2]]);
		expect(await questions()).toHaveLength(1);
	});

	it("says for whom it gave up and why, until the owner has seen it or it worked after all", async () => {
		const running = await open();
		const [refused, fine, gone] = [await add(), await add(), await add()];
		await running.start();
		// One person at a time, so each request meets the answer meant for it: the worker runs
		// several side by side, and they need not reach the provider in the order they were queued.
		const askAbout = async (id: string) => {
			await queueTagSuggestions(ctx, [id]);
			await running.idle();
		};
		mock().control.enqueue({ status: 401 });
		await askAbout(refused);
		mock().control.enqueue({ value: suggested(["region", "台北"]) });
		await askAbout(fine);
		mock().control.enqueue({ status: 401 });
		await askAbout(gone);

		// A refused key is not tried again.
		expect((await jobs()).map((job) => [job.status, job.attempts])).toEqual([
			["failed", 1],
			["done", 1],
			["failed", 1],
		]);
		const status = await tagSuggestionStatus(ctx.db);
		expect(status).toMatchObject({ waiting: 0, failedCount: 2 });
		// Newest first.
		expect(status.failed.map((failure) => failure.personId)).toEqual([gone, refused]);
		for (const failure of status.failed) {
			expect(failure.error).toMatch(/\S/);
			expect(failure.at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
		}

		// Whoever is archived since is nobody to report on.
		await archivePerson(ctx, gone, "owner");
		expect(await tagSuggestionStatus(ctx.db)).toMatchObject({
			failedCount: 1,
			failed: [{ personId: refused }],
		});

		// Asked again: waiting while it is, and no longer a failure once it worked.
		mock().control.enqueue({ value: suggested(["region", "台北"]) });
		expect(await queueTagSuggestions(ctx, [refused])).toMatchObject({ queued: 1 });
		expect(await tagSuggestionStatus(ctx.db)).toEqual({ waiting: 1, failedCount: 0, failed: [] });
		await running.idle();
		expect(await tagSuggestionStatus(ctx.db)).toEqual({ waiting: 0, failedCount: 0, failed: [] });

		// The failures that are left can be put away; what was done stays.
		expect(await clearFailedTagSuggestions(ctx.db)).toBe(2);
		expect((await jobs()).map((job) => job.status)).toEqual(["done", "done"]);
		expect(await clearFailedTagSuggestions(ctx.db)).toBe(0);
	});

	it("reports it when the provider was taken away while people waited", async () => {
		const running = await open({});
		const id = await add();
		await saveAiSettings(ctx, {
			provider: "openai-compatible",
			model: "mock-gpt-small",
			baseUrl: mock().url,
			apiKey: MOCK_API_KEY,
		});
		await queueTagSuggestions(ctx, [id]);
		await saveAiSettings(ctx, { provider: null, model: "", baseUrl: null, apiKey: "" });

		await running.start();
		await running.idle();

		expect(mock().control.requests).toHaveLength(0);
		expect((await jobs()).map((job) => [job.status, job.attempts])).toEqual([["failed", 1]]);
		expect(await tagSuggestionStatus(ctx.db)).toMatchObject({
			failedCount: 1,
			failed: [{ personId: id, error: expect.stringContaining("needs an AI provider") }],
		});
	});

	it("hands the request back when the server stops while the provider is thinking", async () => {
		const running = await open();
		const id = await add();
		mock().control.enqueue({ hold: "suggest", value: suggested(["region", "台北"]) });
		await queueTagSuggestions(ctx, [id]);
		await running.start();
		await held(mock().control, "suggest");
		// Being worked on is still waiting, as far as the owner is concerned.
		expect((await jobs()).map((job) => job.status)).toEqual(["running"]);
		expect(await tagSuggestionStatus(ctx.db)).toEqual({ waiting: 1, failedCount: 0, failed: [] });

		await running.stop();
		mock().control.release("suggest");

		// Not done, not failed, and the interrupted attempt is not counted.
		expect((await jobs()).map((job) => [job.status, job.attempts, job.result])).toEqual([
			["queued", 0, null],
		]);
		expect(await questions()).toEqual([]);
	});

	it("lists only as many failures as the owner can read, and counts them all", async () => {
		await open();
		const at = ctx.now().toISOString();
		const ids: string[] = [];
		for (let index = 0; index < 55; index += 1)
			ids.push(await add(person({ local: `人${index}` })));
		await queueTagSuggestions(ctx, ids);
		await ctx.db
			.updateTable("job")
			.set({ status: "failed", last_error: "The provider refused the key", finished_at: at })
			.execute();
		// A job of another kind, and one whose payload names nobody, are not this module's.
		await ctx.db
			.updateTable("job")
			.set({ payload_json: "{}" })
			.where("dedupe_key", "=", tagJobKey(ids[0] ?? ""))
			.execute();
		await ctx.db
			.updateTable("job")
			.set({ kind: "card.read" })
			.where("dedupe_key", "=", tagJobKey(ids[1] ?? ""))
			.execute();

		const status = await tagSuggestionStatus(ctx.db);
		expect(status.waiting).toBe(0);
		expect(status.failedCount).toBe(53);
		expect(status.failed).toHaveLength(50);
		expect(status.failed[0]).toEqual({
			personId: ids[54],
			error: "The provider refused the key",
			at,
		});
		expect(status.failed.at(-1)?.personId).toBe(ids[5]);
		// Only its own failures are put away.
		expect(await clearFailedTagSuggestions(ctx.db)).toBe(54);
		expect(await ctx.db.selectFrom("job").select("kind").execute()).toEqual([
			{ kind: "card.read" },
		]);
	});
});
