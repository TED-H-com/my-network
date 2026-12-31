import sharp from "sharp";
import { afterEach, beforeEach, expect, it } from "vitest";
import { cardContact, draft, draftIdentity, relationship } from "../../../test/helpers/drafts.ts";
import { signedInApp } from "../../../test/helpers/http.ts";
import { createTestRuntime, type TestRuntime } from "../../../test/helpers/runtime.ts";
import { Hold, readsTable } from "../../../test/helpers/staging.ts";
import { type CardsQuery, cardListSchema } from "../../shared/api.ts";
import { newId } from "../../shared/ids.ts";
import { migrateTo, migrateToLatest } from "../db/connect.ts";
import { SEARCH_KEY_VERSION } from "../db/search-fold.ts";
import {
	createCard,
	createCardWithDraft,
	listCards,
	loadCardRow,
	resetCardDraft,
	saveCardDraft,
	saveCardRelationship,
} from "./cards.ts";
import { confirmCard } from "./confirm.ts";
import { archiveCard } from "./lifecycle.ts";

let runtime: TestRuntime;
let front: Buffer;
beforeEach(async () => {
	runtime = await createTestRuntime({}, { faces: null });
	front = await sharp({ create: { width: 400, height: 200, channels: 3, background: "white" } })
		.png()
		.toBuffer();
});
afterEach(async () => runtime.dispose());

const fields = draft(
	{ local: "張虛構", latin: "Ｆable Quill" },
	[
		draftIdentity({ local: "臺灣星紙社", latin: "Star Paper" }, [
			{ local: "編輯", latin: "Editor" },
		]),
		draftIdentity(
			{ local: "雲海", latin: "Lunar" },
			[
				{ local: "助理", latin: "Assistant" },
				{ local: "製圖員", latin: "Cartographer" },
			],
			{
				department: { local: "設計部", latin: "Sketches" },
				contacts: [
					cardContact("mobile", "0912-000-000", { label: "直撥" }),
					cardContact("address", "臺北市虛構路７號", { valueLatin: "Imaginary Rd", label: "分社" }),
					cardContact("website", "https://quill.example.org", { label: "作品集" }),
				],
			},
		),
	],
	{
		sharedContacts: [
			cardContact("email", "quill_01@example.com", { label: "信箱" }),
			cardContact("phone", "+886 2 2345 0000", { label: "總機" }),
		],
		otherText: ["印刷標語", "Sale 50% off", "Path\\Leaf"],
		uncertain: [{ path: "person.name.local", reason: "ExcludedReason" }],
	},
);
const meeting = relationship({ occasion: "Workshop", introducerText: "Guide", note: "Sunset" });
const replacement = draft({ latin: "Replacement" }, []);
async function ids(q: string, status: CardsQuery["status"] = "active") {
	return (await listCards(runtime.ctx.db, { q, status, limit: 50 })).items.map((row) => row.id);
}

it("indexes capture, edit, meeting changes, reset and confirmation without stale fields", async () => {
	const { ctx } = runtime;
	const { id } = await createCard(ctx, { front, relationship: meeting });
	expect(await ids("workshop guide sunset")).toEqual([id]);
	await saveCardDraft(ctx, id, fields);
	expect(await ids("sunset star")).toEqual([id]);
	await saveCardRelationship(ctx, id, relationship({ note: "Evening" }), "owner");
	expect(await ids("sunset")).toEqual([]);
	expect(await ids("evening star")).toEqual([id]);
	await resetCardDraft(ctx, id);
	expect(await ids("star")).toEqual([]);
	expect(await ids("Evening")).toEqual([id]);
	await confirmCard(
		ctx,
		id,
		{
			draft: replacement,
			personId: null,
			baseUpdatedAt: null,
			isSelf: false,
			relationship: meeting,
			faceIds: [],
		},
		"owner",
	);
	expect(await ids("replacement guide workshop sunset", "confirmed")).toEqual([id]);
	expect(await ids("evening")).toEqual([]);
});

it("keeps an intervening meeting edit in the saved draft key", async () => {
	const { ctx } = runtime;
	const { id } = await createCard(ctx, { front });
	const hold = new Hold(readsTable("card"));
	const editing = saveCardDraft({ ...ctx, db: ctx.db.withPlugin(hold) }, id, fields);
	await hold.reached;
	try {
		await saveCardRelationship(ctx, id, meeting, "owner");
	} finally {
		hold.release();
	}
	await editing;
	expect(await ids("sunset paper")).toEqual([id]);
});

it("finds a standalone draft by its reading and its nickname", async () => {
	const { ctx } = runtime;
	const named = draft({ local: "某羽" }, []);
	const { id } = await createCardWithDraft(ctx, {
		front,
		draft: { ...named, person: { ...named.person, reading: "Moyu", nickname: "羽毛筆" } },
	});
	await createCardWithDraft(ctx, { front, draft: fields });
	expect(await ids("moyu")).toEqual([id]);
	expect(await ids("羽毛筆")).toEqual([id]);
});
it("folds every role, both scripts, contact labels, numbers and printed text in standalone drafts", async () => {
	const { ctx } = runtime;
	const { id } = await createCardWithDraft(ctx, { front, draft: fields });
	const other = await createCardWithDraft(ctx, {
		front,
		draft: draft({ local: "张虚构" }, [], { otherText: ["台湾星纸社"] }),
	});
	for (const q of ["張虛構", "张虚构", "臺灣星紙社", "台湾星纸社"])
		expect(await ids(q), q).toEqual([other.id, id]);
	for (const q of [
		"fable ＱＵＩＬＬ",
		"star 編輯 editor",
		"雲海 lunar 设计部 sketches",
		"助理 assistant 制图员 cartographer",
		"直拨 0912 000 000",
		"0912-000-000",
		"+886-912-000-000",
		"+886 912 000 000",
		"總機 02-2345-0000",
		"信箱 Quill_01@example.com",
		"作品集 quill.example.org",
		"分社 虚构路7 Imaginary",
		"印刷标语",
		"star\n\t總機",
		"fable quill star editor lunar sketches assistant cartographer 直撥 分社 作品集 信箱 印刷",
	])
		expect(await ids(q), q).toEqual([id]);
	for (const q of [
		"ExcludedReason",
		"star missing",
		"star high",
		"starpaperlunar",
		"fable quill star editor lunar sketches assistant cartographer 直撥 分社 作品集 信箱 missing",
	])
		expect(await ids(q), q).toEqual([]);
	await saveCardDraft(ctx, id, replacement);
	expect(await ids("quill")).toEqual([]);
	await resetCardDraft(ctx, id);
	expect(await ids("quill")).toEqual([id]);
	expect(await ids("replacement")).toEqual([]);
});

it("matches percent, underscore and backslash literally alone and inside terms", async () => {
	const { ctx } = runtime;
	const { id } = await createCardWithDraft(ctx, { front, draft: fields });
	await createCardWithDraft(ctx, {
		front,
		draft: { ...replacement, otherText: ["50xoff", "quillX01", "pathXleaf", "pathleaf"] },
	});
	for (const q of ["%", "_", "\\", "50%off", "quill_01", "path\\leaf", "５０％", "quill01"])
		expect(await ids(q), q).toEqual([id]);
});

it("trims q and accepts 200 characters but rejects 201 on both routes", async () => {
	const client = await signedInApp(runtime);
	const q = "a".repeat(200);
	const { id } = await createCardWithDraft(runtime.ctx, {
		front,
		draft: { ...fields, otherText: [q] },
	});
	const list = "/api/cards?q=";
	for (const path of [list, `/api/cards/${id}/neighbours?q=`]) {
		expect((await client.request(`${path}%20${q}%20`)).status).toBe(200);
		expect((await client.request(`${path + q}b`)).status).toBe(400);
	}
	for (const query of [q, "", "%20%20"]) {
		const result = cardListSchema.parse(await (await client.request(list + query)).json());
		expect(result.items.map((item) => item.id)).toEqual([id]);
	}
});

it("intersects q with every status, person, cursor page and both neighbour seeks", async () => {
	const { ctx } = runtime;
	const client = await signedInApp(runtime);
	const add = async (value = fields) =>
		(await createCardWithDraft(ctx, { front, draft: value })).id;
	const last = await add();
	await add(replacement);
	const confirmed = await add();
	const { personId } = await confirmCard(
		ctx,
		confirmed,
		{
			draft: fields,
			relationship: meeting,
			faceIds: [],
			personId: null,
			baseUpdatedAt: null,
			isSelf: false,
		},
		"owner",
	);
	const archived = await add();
	await archiveCard(ctx, archived, "owner");
	const first = await add();
	await add(replacement);
	expect(await ids("Quill")).toEqual([first, confirmed, last]);
	expect(await ids("Quill", "confirmed")).toEqual([confirmed]);
	expect(await ids("Quill", "archived")).toEqual([archived]);
	expect(await ids("Quill", "draft")).toEqual([first, last]);
	expect(
		(await listCards(ctx.db, { status: "active", personId, q: "absent", limit: 1 })).items,
	).toEqual([]);
	const query = "?status=draft&q=Quill";
	const page = async (extra: string) =>
		cardListSchema.parse(await (await client.request(`/api/cards${query}&limit=1${extra}`)).json());
	expect(await page("")).toMatchObject({ items: [{ id: first }], nextCursor: first });
	expect(await page(`&cursor=${first}`)).toMatchObject({ items: [{ id: last }], nextCursor: null });
	const neighbours = async (id: string) =>
		(await client.request(`/api/cards/${id}/neighbours${query}`)).json();
	expect(await neighbours(first)).toEqual({ previous: null, next: last });
	expect(await neighbours(last)).toEqual({ previous: first, next: null });
	expect(await neighbours(confirmed)).toEqual({ previous: first, next: last });
});

it("rebuilds every card batch on a version 1 upgrade and uses only stored keys until startup", async () => {
	const { ctx, database } = runtime;
	const { id } = await createCardWithDraft(ctx, { front, draft: fields, relationship: meeting });
	const row = await loadCardRow(ctx.db, id);
	for (let i = 0; i < 20; i++)
		await ctx.db
			.insertInto("card")
			.values({ ...row, id: newId(), status: "archived" })
			.execute();
	await migrateTo(database, "0010_card_import");
	await ctx.db
		.updateTable("setting")
		.set({ value_json: "1" })
		.where("key", "=", "searchKeyVersion")
		.execute();
	expect(await migrateToLatest(database)).toEqual([
		"0011_card_search",
		"0012_name_parts",
		"0013_card_research",
		"0014_reading_compare",
		"0015_google_erasure_legacy",
	]);
	expect((await loadCardRow(ctx.db, id)).search_text).toBe("");
	expect(await ids("quill")).toEqual([]);
	runtime = await runtime.reopen();
	expect(SEARCH_KEY_VERSION).toBe(2);
	expect(await ids("quill sunset")).toEqual([id]);
	expect(await ids("quill sunset", "archived")).toHaveLength(20);
	expect(await loadCardRow(runtime.ctx.db, id)).toEqual(row);
});
