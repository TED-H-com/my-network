import { createWriteStream } from "node:fs";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { loadavg } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cliProvider } from "../../../../test/helpers/cli.ts";
import { signedInApp, type TestClient } from "../../../../test/helpers/http.ts";
import { person } from "../../../../test/helpers/people.ts";
import { createTestRuntime, type TestRuntime } from "../../../../test/helpers/runtime.ts";
import { walletZip } from "../../../../test/helpers/wallet.ts";
import { useMockUpstream } from "../../../../tools/mock-upstream/testkit.ts";
import { emptyRelationship } from "../../../shared/confirm.ts";
import { editFromDetail } from "../../../shared/edit.ts";
import { AppError } from "../../../shared/errors.ts";
import { CHECK_REASONS } from "../../../shared/extraction.ts";
import { fullFrameQuad } from "../../../shared/geometry.ts";
import { newId } from "../../../shared/ids.ts";
import {
	walletPageSchema,
	walletPreviewSchema,
	walletStatusSchema,
} from "../../../shared/wallet.ts";
import { createApiToken } from "../../auth/tokens.ts";
import * as hashes from "../../blobs/store.ts";
import { restoreInstallationBackup, writeInstallationBackup } from "../../domain/backup.ts";
import * as cards from "../../domain/cards.ts";
import * as confirmation from "../../domain/confirm.ts";
import * as imports from "../../domain/import.ts";
import { deleteCard } from "../../domain/lifecycle.ts";
import { getPerson, savePerson } from "../../domain/people.ts";
import * as personEdits from "../../domain/person-edit.ts";
import { createCardWork } from "../../domain/pipeline.ts";
import { normalizePhoto } from "../../imaging/normalize.ts";
import * as wallet from "../../import/wallet/apply.ts";
import * as preview from "../../import/wallet/preview.ts";

const root = "/api/import/wallet";
const originalImageFile = "images/card-1.png";
const displayImageFile = "images/card-1-display.png";
const fn = "Foxtrot Fictional";
const first = { fn, originalImageFile, timestamp: 1 };
const second = { ...first, timestamp: 2 };
const suggested = { rest: "suggested", decisions: [] };
let runtime: TestRuntime;
let client: TestClient;
let now: number;
let front: Buffer;
let crop: Buffer;
beforeEach(async () => {
	now = Date.now();
	runtime = await createTestRuntime(
		{ MYNETWORK_TIME_ZONE: "Asia/Taipei" },
		{ now: () => new Date(now) },
	);
	client = await signedInApp(runtime);
	const image = (width: number, height: number, background: string) =>
		sharp({ create: { width, height, channels: 3, background } })
			.png()
			.toBuffer();
	front = await image(160, 80, "blue");
	crop = await image(90, 50, "white");
});
afterEach(async () => {
	vi.restoreAllMocks();
	await runtime.dispose();
});

type FilePreview = Awaited<ReturnType<typeof preview.walletPage>> & {
	token: string;
	digest: string;
};
async function upload(rows: unknown[], query = "") {
	const zip = await walletZip([
		["data.json", JSON.stringify(rows)],
		[originalImageFile, front],
		[displayImageFile, crop],
	]);
	const body = new FormData();
	body.set("file", new File([new Uint8Array(zip)], "sample.zip"));
	return client.request(`${root}/preview${query}`, { method: "POST", body });
}
async function stage(rows: unknown[], query = "") {
	const response = await upload(rows, query);
	expect(response.status).toBe(200);
	return (await response.json()) as FilePreview;
}
function url(file: FilePreview, suffix = "/apply") {
	return `${root}/${file.token}${suffix}?digest=${file.digest}`;
}
function post(input: unknown = suggested) {
	return {
		method: "POST",
		body: JSON.stringify(input),
		headers: { "Content-Type": "application/json" },
	};
}
async function start(file: FilePreview, input: unknown = suggested) {
	const response = await client.request(url(file), post(input));
	expect(response.status).toBe(202);
	expect(await response.json()).toMatchObject({
		state: "running",
		processed: 0,
		total: file.summary.total,
	});
}
async function status(file: FilePreview) {
	const response = await client.request(url(file));
	expect(response.status).toBe(200);
	const body = await response.json();
	expect(walletStatusSchema.parse(body)).toEqual(body);
	return body as wallet.WalletStatus;
}
async function finish(file: FilePreview, state = "done") {
	return vi.waitUntil(
		async () => {
			const report = await status(file);
			return report.state === state ? report : undefined;
		},
		{ interval: 20, timeout: 90000 },
	);
}
async function run(file: FilePreview, input: unknown = suggested) {
	await start(file, input);
	return finish(file);
}
async function refusal(response: Response, code: number, reason: string, extra = {}) {
	expect(response.status).toBe(code);
	expect(await response.json()).toMatchObject({ error: { details: { reason, ...extra } } });
}
const people = () => runtime.ctx.db.selectFrom("person").selectAll().execute();
const stored = () => runtime.ctx.db.selectFrom("card").selectAll().execute();

describe("confirmed ZIP", () => {
	const mock = useMockUpstream();
	it("keeps printed fields, supplied crops, relationships and Review local through preparation", async () => {
		await runtime.close();
		runtime = await createTestRuntime(
			{ ...cliProvider(mock().url), MYNETWORK_TIME_ZONE: "Asia/Taipei" },
			{},
			runtime.dataDir,
		);
		client = await signedInApp(runtime);
		const { ctx } = runtime;
		const card = {
			firstName: "虛構",
			lastName: "測",
			orgName: "星紙測試社",
			companyEn: "Star Paper Fictional",
			orgUnit: "測試部",
			title: "製圖員",
			emails: [{ type: "work", value: "star@example.org" }],
			phones: [{ type: "home", value: "+1 202 555 0122", ext: "321" }],
			originalImageFile,
			displayImageFile,
			cropQuad: fullFrameQuad(0.75, 0.75),
			categories: "紙、星",
			createdAt: "2026-08-01T19:22:00Z",
			note: "臺北測試",
		};
		const file = await stage(
			[
				card,
				{ fn, note: "Contact note", categories: "星", emails: [{ value: "other@example.org" }] },
			],
			"?allCategories=1&useCreationDate=1",
		);
		expect(file.rows.map((r) => r.suggested)).toEqual(["new", "new"]);
		expect(await status(file)).toMatchObject({ state: "idle", total: 2, processed: 0 });
		const report = await run(file);
		expect(report).toMatchObject({
			processed: 2,
			counts: { cardsWithContact: 1, contactsCreated: 1, failed: 0 },
		});
		expect(JSON.stringify(report)).not.toContain("測");
		const [saved] = await stored();
		expect.assert(saved?.person_id);
		const work = createCardWork(ctx);
		try {
			await work.idle();
		} finally {
			await work.stop();
		}
		expect(mock().control.requests).toEqual([]);
		expect(await ctx.db.selectFrom("ai_usage").selectAll().execute()).toEqual([]);
		expect(await cards.getCardDetail(ctx.db, saved.id)).toMatchObject({
			status: "confirmed",
			processStatus: "ready",
			extractionStatus: "not_requested",
			relationship: {
				...emptyRelationship(),
				note: `${card.note}\n— 名片快手 —\n姓氏：測\n名字：虛構`,
				receivedDate: "2026-08-02",
			},
			draft: file.rows[0]?.draft,
			images: [
				{
					side: "front",
					cropMethod: "supplied",
					quad: fullFrameQuad(120, 60),
					originalSha: hashes.sha256Hex((await normalizePhoto(front)).bytes),
					croppedSha: hashes.sha256Hex((await normalizePhoto(crop)).bytes),
				},
			],
		});
		const person = await getPerson(ctx.db, saved.person_id);
		expect(person).toMatchObject({
			name: { local: "測虛構" },
			isSelf: false,
			contacts: [{ kind: "phone", value: card.phones[0]?.value, label: "住家", extension: "321" }],
			identities: [
				{
					organization: { name: { local: card.orgName, latin: card.companyEn } },
					department: { local: card.orgUnit },
					titles: [{ title: { local: card.title } }],
					contacts: [{ kind: "email", value: card.emails[0]?.value }],
				},
			],
		});
		expect(person.tags.map((t) => t.name).sort()).toEqual(["星", "紙"]);
		const review = await ctx.db
			.selectFrom("review_item")
			.selectAll()
			.where("kind", "=", "field_uncertain")
			.executeTakeFirstOrThrow();
		expect(review).toMatchObject({ person_id: person.id, card_id: saved.id, status: "open" });
		expect(JSON.parse(review.payload_json)).toEqual({
			fields: [
				{ path: "person.name.local", reason: CHECK_REASONS.walletNameOrder, value: "測虛構" },
			],
		});
		const other = (await people()).find((p) => p.id !== person.id);
		expect.assert(other);
		expect(await getPerson(ctx.db, other.id)).toMatchObject({
			name: { latin: fn },
			note: "Contact note",
			tags: [{ name: "星", category: "custom" }],
			contacts: [{ value: "other@example.org" }],
		});
	});
});

it("rechecks matches in file order, respects explicit new, and never confirms a duplicate key", async () => {
	const events: string[] = [];
	runtime.ctx.events.subscribe((event) => events.push(event.type));
	const file = await stage([
		first,
		second,
		{ fn },
		first,
		{ ...first, timestamp: 3 },
		{ originalImageFile, title: "Only role", timestamp: 4 },
	]);
	expect(file.rows.map((r) => r.suggested)).toEqual([
		"new",
		"draft",
		"undecided",
		"draft",
		"draft",
		"draft",
	]);
	const report = await run(file, {
		rest: "suggested",
		decisions: [{ position: 5, action: "new" }],
	});
	expect(report).toMatchObject({
		processed: 6,
		counts: {
			cardsWithContact: 2,
			cardsWaiting: 2,
			undecided: 1,
			skipped: { already_here: 1 },
			failed: 0,
		},
		waiting: [{ position: 2 }, { position: 6 }],
		undecided: [{ position: 3 }],
	});
	expect(events).toEqual(["card", "job", "person"]);
	expect(await people()).toHaveLength(2);
	expect(await stored()).toHaveLength(4);
	for (const row of report.waiting)
		expect(await cards.getCardDetail(runtime.ctx.db, row.cardId)).toMatchObject({
			status: "draft",
			draftSource: "import",
			draft: file.rows[row.position - 1]?.draft,
			personId: null,
		});
});

it("matches a person saved after preview and leaves a deleted card alone", async () => {
	const { ctx } = runtime;
	const file = await stage([first, { ...second, fn: "Other Fictional" }]);
	expect(file.rows.map((r) => r.suggested)).toEqual(["new", "new"]);
	await savePerson(ctx, null, { edit: person({ latin: fn }), baseUpdatedAt: null }, "owner");
	const key = file.rows[1]?.identity;
	expect.assert(key);
	const gone = await cards.createCard(ctx, { front, clientKey: key });
	await deleteCard(ctx, gone.id, "owner");
	expect((await run(file)).counts).toMatchObject({
		cardsWaiting: 1,
		cardsWithContact: 0,
		skipped: { deleted: 1 },
	});
	expect((await stage([first, second])).rows.map((r) => r.suggested)).toEqual([null, null]);
});

it("compares only the creation record after editing, confirming and adjusting a picture", async () => {
	const { ctx } = runtime;
	const file = await stage([first, second]);
	const report = await run(file, { rest: "skip", decisions: [{ action: "draft", position: 1 }] });
	expect(report.counts.skipped.decision).toBe(1);
	const id = report.waiting[0]?.cardId;
	const row = file.rows[0];
	const other = file.rows[1];
	expect.assert(id && row && other);
	expect((await cards.loadCardRow(ctx.db, id)).search_text).toContain("foxtrotfictional");
	const draft = structuredClone(row.draft);
	draft.person.name.latin = "Owner Edit Example";
	await cards.saveCardDraft(ctx, id, draft);
	await confirmation.confirmCard(
		ctx,
		id,
		{
			draft,
			personId: null,
			isSelf: false,
			baseUpdatedAt: null,
			relationship: emptyRelationship(),
			faceIds: [],
		},
		"owner",
	);
	await cards.adjustCardImage(ctx, id, "front", { quad: null, rotation: 90 }, "owner");
	const actions = await ctx.db
		.selectFrom("change_log")
		.select("action")
		.where("entity_id", "=", id)
		.execute();
	expect(actions.map((r) => r.action).sort()).toEqual(["adjust_picture", "confirm", "create"]);
	await cards.createCardWithDraft(ctx, { front, clientKey: other.identity, draft });
	const same = await stage([first, second]);
	expect(same.rows.map((r) => r.contentMatch)).toEqual(["same", "unknown"]);
	const changed = await stage([{ ...first, note: "Changed" }]);
	expect(changed.rows[0]).toMatchObject({
		status: "alreadyHere",
		contentMatch: "different",
		suggested: null,
	});
	expect(
		(await run(changed, { rest: "skip", decisions: [{ position: 1, action: "new" }] })).counts
			.skipped.already_here,
	).toBe(1);
	expect(await cards.getCardDetail(ctx.db, id)).toMatchObject({
		draft,
		relationship: emptyRelationship(),
	});
});

it("checks the entire decision list before starting and restricts write access", async () => {
	const file = await stage([
		first,
		{ fn },
		{ originalImageFile, orgName: "  ", phones: [{ value: "  " }] },
	]);
	const { ctx } = runtime;
	const token = async (scope: "write" | "read") => ({
		Authorization:
			"Bearer " +
			(await createApiToken(ctx.db, ctx.now().toISOString(), { name: scope, scope })).token,
	});
	const read = await token("read");
	const write = await token("write");
	for (const method of ["GET", "DELETE", "POST"]) {
		expect((await client.anonymous(url(file), { method, headers: read })).status).toBe(403);
		expect((await client.anonymous(url(file), { method })).status).toBe(401);
		await refusal(await client.request(`${url(file)}bad`, { method }), 404, "wallet_missing");
	}
	await refusal(
		await client.request(url(file), { method: "POST", body: "{" }),
		400,
		"wallet_request",
	);
	expect(
		(await client.request(url(file), { headers: { "Sec-Fetch-Site": "cross-site" } })).status,
	).toBe(403);
	for (const value of [{ decisions: [] }, { rest: "new", decisions: [] }, { rest: "suggested" }])
		await refusal(await client.request(url(file), post(value)), 400, "wallet_request");
	for (const [decision, reason] of [
		[{ position: 2, action: "merge" }, "wallet_decision"],
		[{ position: 1, action: "new", personId: newId() }, "wallet_decision"],
		[{ position: 1, action: "merge", personId: newId() }, "wallet_card_merge"],
		[{ position: 2, action: "draft" }, "wallet_contact_draft"],
		[{ position: 2, action: "new", organizationIds: Array(101).fill(null) }, "wallet_decision"],
		[{ position: 1, action: "new", organizationIds: [null] }, "wallet_card_organizations"],
		[{ position: 3, action: "new" }, "wallet_empty_card"],
		[{ position: 0, action: "skip" }, "wallet_decision"],
		[{ position: 1, action: "skip", personId: newId() }, "wallet_decision"],
		[{ position: 1, action: "draft", organizationIds: [] }, "wallet_decision"],
		[{ position: 2, action: "merge", personId: newId(), note: "" }, "wallet_decision"],
		[{ position: 2, action: "merge", personId: "someone" }, "wallet_decision"],
		[{ position: 4, action: "new" }, "wallet_decision_position"],
	] as const)
		await refusal(
			await client.request(url(file), post({ rest: "suggested", decisions: [decision] })),
			400,
			reason,
			{ position: decision.position },
		);
	const decision = { position: 1, action: "new" };
	await refusal(
		await client.request(url(file), post({ rest: "skip", decisions: [decision, decision] })),
		400,
		"wallet_decision_position",
		{ position: 1 },
	);
	expect((await status(file)).state).toBe("idle");
	expect(await stored()).toEqual([]);
	expect(await people()).toEqual([]);
	expect((await client.anonymous(url(file), { ...post(), headers: write })).status).toBe(202);
	expect((await client.anonymous(url(file), { headers: write })).status).toBe(200);
	expect((await client.anonymous(url(file), { method: "DELETE", headers: write })).status).toBe(
		200,
	);
});

it("distinguishes note limits, blocked rows and both skip choices", async () => {
	const rows = [
		{ ...first, note: "a".repeat(4000) },
		{ ...second, note: "b".repeat(4001) },
		{ fn: "Another Example", note: "c".repeat(20000) },
		{ fn, note: "d".repeat(20001) },
		{ fn: "x".repeat(501) },
		{ fn: "Skipped Example" },
	];
	const file = await stage(rows);
	await refusal(await client.request(url(file), post()), 409, "wallet_note_choice");
	expect(file.rows[1]?.problems).toMatchObject([{ field: "note", actual: 4001, limit: 4000 }]);
	expect(file.rows[3]?.problems).toMatchObject([{ field: "note", actual: 20001, limit: 20000 }]);
	const skipped = await stage(rows, "?longNotes=skip");
	expect(skipped.rows.map((r) => r.suggested)).toEqual(["new", null, "new", null, null, "new"]);
	expect(
		(
			await run(skipped, {
				rest: "suggested",
				decisions: [2, 4, 5, 6].map((position) => ({
					position,
					action: position === 6 ? "skip" : "new",
				})),
			})
		).counts,
	).toMatchObject({
		cardsWithContact: 1,
		contactsCreated: 1,
		skipped: { blocked: 1, long_note: 2, decision: 1 },
		failed: 0,
	});
	expect((await stored())[0]?.note).toEqual(rows[0]?.note);
	expect((await people()).map((p) => p.note)).toContain(rows[2]?.note);
});

it("merges only on request, appends a note once under its date, and isolates organization choices", async () => {
	const { ctx } = runtime;
	const file = await stage(
		[
			{ fn, companyEn: "Blue Fictional" },
			{ fn, companyEn: "Red Fictional", note: "Added note", categories: "Paper" },
		],
		"?allCategories=1",
	);
	const events: string[] = [];
	ctx.events.subscribe((event) => events.push(event.type));
	expect((await run(file)).counts).toMatchObject({ contactsCreated: 1, undecided: 1 });
	expect(events).toEqual(["person"]);
	const [target] = await people();
	expect.assert(target);
	const org = (await getPerson(ctx.db, target.id)).identities[0]?.organization?.id;
	expect.assert(org);
	const merge = {
		rest: "skip",
		decisions: [
			{
				position: 2,
				action: "merge",
				personId: target.id,
				organizationIds: [org, ...Array(99).fill(null)],
			},
		],
	};
	let note = "";
	for (let i = 1; i <= 2; i++) {
		expect((await run(file, { ...merge, expectedRun: i })).counts.contactsMerged).toBe(1);
		const current = await getPerson(ctx.db, target.id);
		// The second merge finds its line already in the note and adds nothing.
		if (i === 1) {
			note = current.note;
			expect(note).toMatch(/^— 匯入 \d{4}-\d{2}-\d{2} —\nAdded note$/);
		} else expect(current.note).toBe(note);
		expect(current.tags.map((t) => t.name)).toContain("Paper");
		expect(current.identities.map((r) => r.organization?.id)).toEqual([org]);
	}
	const rejected = await run(file, {
		expectedRun: 3,
		rest: "skip",
		decisions: [{ position: 2, action: "new", organizationIds: [newId()] }],
	});
	expect(rejected.failed).toMatchObject([{ position: 2, reason: "organization_missing" }]);
	expect(
		(
			await run(file, {
				expectedRun: rejected.run,
				rest: "skip",
				decisions: [{ position: 2, action: "new" }],
			})
		).counts.contactsCreated,
	).toBe(1);
	expect(await ctx.db.selectFrom("organization").select("id").execute()).toHaveLength(2);
});

it("joins a category to the stored tag of that name, whatever its category", async () => {
	const { ctx } = runtime;
	const holder = await savePerson(
		ctx,
		null,
		{
			edit: person(
				{ latin: "Holder Example" },
				{ tags: [{ name: "Paper", category: "industry", source: "user" }] },
			),
			baseUpdatedAt: null,
		},
		"owner",
	);
	const file = await stage(
		[
			{ ...first, categories: "paper、Fresh、PAPER" },
			{ fn: "Another Example", categories: "PAPER" },
			{ fn: "Third Example", categories: "Paper、Fresh" },
			{ ...second, categories: "paper、PAPER" },
		],
		"?allCategories=1",
	);
	const report = await run(file, {
		rest: "suggested",
		decisions: [{ position: 3, action: "merge", personId: holder.id }],
	});
	expect(report.counts).toMatchObject({
		cardsWithContact: 1,
		cardsWaiting: 1,
		contactsCreated: 1,
		contactsMerged: 1,
		failed: 0,
	});
	// A draft left for the owner shows the stored tag once, not two spellings of it.
	const [waiting] = report.waiting;
	expect.assert(waiting);
	expect((await cards.getCardDetail(ctx.db, waiting.cardId)).draft.tags).toEqual([
		{ name: "Paper", category: "industry" },
	]);
	expect(
		await ctx.db.selectFrom("tag").select(["name", "category"]).orderBy("name").execute(),
	).toEqual([
		{ name: "Fresh", category: "custom" },
		{ name: "Paper", category: "industry" },
	]);
	const tagsOf = new Map<string, string[]>();
	for (const row of await people()) {
		const saved = await getPerson(ctx.db, row.id);
		tagsOf.set(saved.name.latin, saved.tags.map((tag) => `${tag.category} ${tag.name}`).sort());
	}
	expect(Object.fromEntries(tagsOf)).toEqual({
		"Holder Example": ["custom Fresh", "industry Paper"],
		[fn]: ["custom Fresh", "industry Paper"],
		"Another Example": ["industry Paper"],
	});
});

const named = {
	fn: "歐陽娜娜",
	lastName: "歐陽",
	firstName: "娜娜",
	nameEn: "Nana Fictional",
	surnameEn: "Fictional",
	givenNameEn: "Nana",
};
const namedNote = "— 名片快手 —\n姓氏：歐陽\n名字：娜娜\n英文姓氏：Fictional\n英文名字：Nana";

it.each([
	["matching", { ...first, surnameEn: "Fictional", givenNameEn: "Foxtrot" }],
	["different", { ...first, surnameEn: "Example", givenNameEn: "Orbit" }],
	["absent", first],
] as const)("undo removes an untouched pictured contact with %s name parts", async (_, row) => {
	const file = await stage([row]);
	expect((await run(file)).counts).toMatchObject({ cardsWithContact: 1, failed: 0 });
	const [card] = await stored();
	expect.assert(card?.person_id);
	expect(await people()).toMatchObject([
		{
			id: card.person_id,
			created_at: card.confirmed_at,
			updated_at: card.confirmed_at,
			name_latin: fn,
			family_latin: "surnameEn" in row ? row.surnameEn : "",
			given_latin: "givenNameEn" in row ? row.givenNameEn : "",
		},
	]);
	const undo = await client.request(`/api/cards/${card.id}/detach`, post({ removeAdded: true }));
	expect(undo.status).toBe(200);
	expect(await undo.json()).toEqual({ personId: card.person_id, personRemoved: true });
	expect(await people()).toEqual([]);
	expect(await stored()).toMatchObject([{ status: "draft", person_id: null, note: card.note }]);
	const { draft, relationship } = await cards.getCardDetail(runtime.ctx.db, card.id);
	const again = await client.request(
		`/api/cards/${card.id}/confirm`,
		post({
			draft,
			relationship,
			personId: null,
			baseUpdatedAt: null,
			isSelf: false,
			faceIds: [],
		}),
	);
	expect(again.status).toBe(200);
	expect(await people()).toMatchObject([{ name_latin: fn, family_latin: "", given_latin: "" }]);
});

it.each([true, false])(
	"keeps the pictured contact on undo after a note edit or with removal off (removeAdded %s)",
	async (removeAdded) => {
		const { ctx } = runtime;
		const file = await stage([{ ...first, surnameEn: "Fictional", givenNameEn: "Foxtrot" }]);
		expect((await run(file)).counts.cardsWithContact).toBe(1);
		const [card] = await stored();
		expect.assert(card?.person_id);
		const before = await getPerson(ctx.db, card.person_id);
		if (removeAdded) {
			// The frozen clock makes this a real edit in the same millisecond as confirmation.
			const edit = { ...editFromDetail(before), note: "Owner correction" };
			await savePerson(ctx, before.id, { edit, baseUpdatedAt: before.updatedAt }, "owner");
		}
		const result = await confirmation.detachCard(ctx, card.id, { removeAdded }, "owner");
		expect(result.personRemoved).toBe(false);
		expect(await getPerson(ctx.db, before.id)).toMatchObject({
			note: removeAdded ? "Owner correction" : "",
			familyName: { latin: "Fictional" },
			givenName: { latin: "Foxtrot" },
		});
	},
);

it.each([
	["Foxtrot", "Fictional", "Foxtrot"],
	["Orbit", "", ""],
])(
	"keeps pictureless new and merge rules for the %s pair",
	async (givenNameEn, mergedFamily, mergedGiven) => {
		const { ctx } = runtime;
		const existing = await savePerson(
			ctx,
			null,
			{ edit: person({ latin: fn }), baseUpdatedAt: null },
			"owner",
		);
		const row = { fn, surnameEn: "Fictional", givenNameEn };
		const file = await stage([row, row]);
		const report = await run(file, {
			rest: "skip",
			decisions: [
				{ position: 1, action: "merge", personId: existing.id },
				{ position: 2, action: "new" },
			],
		});
		expect(report.counts).toMatchObject({ contactsCreated: 1, contactsMerged: 1, failed: 0 });
		expect(await stored()).toEqual([]);
		const all = await people();
		expect(all).toHaveLength(2);
		expect(all.find((p) => p.id !== existing.id)).toMatchObject({
			family_latin: "Fictional",
			given_latin: givenNameEn,
		});
		expect(all.find((p) => p.id === existing.id)).toMatchObject({
			family_latin: mergedFamily,
			given_latin: mergedGiven,
		});
	},
);

it("keeps explicit name parts on a pictured draft", async () => {
	const file = await stage([{ ...first, ...named }]);
	const report = await run(file, { rest: "skip", decisions: [{ position: 1, action: "draft" }] });
	expect(report.counts.cardsWaiting).toBe(1);
	expect((await stored())[0]?.note).toBe(namedNote);
	expect(file.rows[0]?.note).toBe(namedNote);
	const id = report.waiting[0]?.cardId;
	expect.assert(id);
	expect((await client.request(url(file, ""), { method: "DELETE" })).status).toBe(204);
	const path = join(runtime.dataDir, "after-import.zip");
	await writeInstallationBackup(runtime.ctx, createWriteStream(path));
	const other = await createTestRuntime();
	try {
		await restoreInstallationBackup(other.ctx, path);
		expect(await cards.getCardDetail(other.ctx.db, id)).toMatchObject({
			status: "draft",
			relationship: { note: namedNote },
		});
	} finally {
		await other.dispose();
	}
});

it("keeps the split on a possible match without changing the existing person", async () => {
	const { ctx } = runtime;
	const edit = person({ local: named.fn, latin: named.nameEn });
	const existing = await savePerson(ctx, null, { edit, baseUpdatedAt: null }, "owner");
	const file = await stage([{ ...named, displayImageFile }]);
	expect(file.rows[0]).toMatchObject({
		suggested: "draft",
		candidates: [{ personId: existing.id }],
	});
	const report = await run(file);
	const id = report.waiting[0]?.cardId;
	expect.assert(id);
	const { draft, relationship } = await cards.getCardDetail(ctx.db, id);
	expect(relationship.note).toBe(namedNote);
	const before = await getPerson(ctx.db, existing.id);
	await confirmation.confirmCard(
		ctx,
		id,
		{
			personId: existing.id,
			baseUpdatedAt: before.updatedAt,
			isSelf: false,
			faceIds: [],
			draft,
			relationship,
		},
		"owner",
		// Even a caller holding the source pair cannot apply it to an existing contact.
		{
			familyName: { local: named.lastName, latin: named.surnameEn },
			givenName: { local: named.firstName, latin: named.givenNameEn },
		},
	);
	expect(await stored()).toMatchObject([
		{ status: "confirmed", note: namedNote, person_id: existing.id },
	]);
	expect(await people()).toMatchObject([
		{ id: existing.id, family_local: "", family_latin: "", given_local: "", given_latin: "" },
	]);
});

it("undo after explicit new keeps a matching contact and its different name parts intact", async () => {
	const { ctx } = runtime;
	const edit = person(
		{ local: named.fn, latin: named.nameEn },
		{
			familyName: { local: "歐", latin: "Existing" },
			givenName: { local: "陽娜娜", latin: "Example" },
		},
	);
	const existing = await savePerson(ctx, null, { edit, baseUpdatedAt: null }, "owner");
	const before = await people();
	const file = await stage([{ ...named, displayImageFile }]);
	expect(file.rows[0]).toMatchObject({
		suggested: "draft",
		candidates: [{ personId: existing.id }],
	});
	const report = await run(file, { rest: "skip", decisions: [{ position: 1, action: "new" }] });
	expect(report.counts).toMatchObject({ cardsWithContact: 1, failed: 0 });
	const [card] = await stored();
	expect.assert(card?.person_id);
	expect(card.person_id).not.toBe(existing.id);
	expect(await getPerson(ctx.db, card.person_id)).toMatchObject({
		familyName: { local: named.lastName, latin: named.surnameEn },
		givenName: { local: named.firstName, latin: named.givenNameEn },
	});
	const undo = await client.request(`/api/cards/${card.id}/detach`, post({ removeAdded: true }));
	expect(await undo.json()).toEqual({ personId: card.person_id, personRemoved: true });
	expect(await people()).toEqual(before);
	expect(await stored()).toMatchObject([{ status: "draft", person_id: null, note: namedNote }]);
});

it("rolls back the initial name write and keeps the labelled draft on failure", async () => {
	const file = await stage([{ ...first, ...named }]);
	const applyEdit = personEdits.applyPersonEdit;
	const write = vi.spyOn(personEdits, "applyPersonEdit").mockImplementationOnce(async (...args) => {
		await applyEdit(...args);
		throw new Error("Write stopped");
	});
	const report = await run(file);
	expect(write).toHaveBeenCalledOnce();
	expect(write.mock.calls[0]?.[3]).toMatchObject({
		familyName: { local: named.lastName, latin: named.surnameEn },
		givenName: { local: named.firstName, latin: named.givenNameEn },
	});
	expect(report).toMatchObject({
		unsaved: 0,
		counts: { cardsWithContact: 0, failed: 1 },
		failed: [
			{ step: "draft", message: "Card saved but confirmation failed", cardId: expect.any(String) },
		],
	});
	expect(await stored()).toMatchObject([
		{ id: report.failed[0]?.cardId, status: "draft", person_id: null, note: namedNote },
	]);
	expect(await people()).toEqual([]);
});

it.each([true, false])(
	"stores both name pairs on a new contact (pictured %s)",
	async (pictured) => {
		const file = await stage([pictured ? { ...first, ...named } : named]);
		expect(file.rows[0]?.note).toBe(pictured ? namedNote : "");
		expect((await run(file)).counts.failed).toBe(0);
		const [saved] = await people();
		expect.assert(saved);
		expect(await getPerson(runtime.ctx.db, saved.id)).toMatchObject({
			familyName: { local: "歐陽", latin: "Fictional" },
			givenName: { local: "娜娜", latin: "Nana" },
			note: "",
		});
		expect((await stored()).map((card) => card.note)).toEqual(pictured ? [namedNote] : []);
	},
);

it("counts the labelled lines at 4000 and 4001 and never drops them with background", async () => {
	const note = "紙".repeat(4000 - namedNote.length - 1);
	const exact = { ...first, ...named, note };
	const rows = [
		exact,
		{ ...exact, timestamp: 2, note: `${note}字` },
		{ ...exact, timestamp: 3, background: "資料" },
	];
	const file = await stage(rows);
	expect(file.rows.map((row) => row.longNote)).toEqual([false, true, true]);
	expect(file.rows[1]?.problems).toEqual([
		{ reason: "wallet_field_limit", field: "note", actual: 4001, limit: 4000 },
	]);
	await refusal(await client.request(url(file), post()), 409, "wallet_note_choice");
	const omitted = await stage(rows, "?longNotes=omitBackground");
	expect(omitted.rows.map((row) => row.canImport)).toEqual([true, false, true]);
	expect(omitted.rows[1]?.note).toBe(`${note}字\n${namedNote}`);
	expect((await run(omitted)).counts.skipped.blocked).toBe(1);
	expect((await stored()).map((card) => card.note)).toEqual(Array(2).fill(`${note}\n${namedNote}`));
});

it("blocks a selected category without searchable text before saving a card", async () => {
	const file = await stage([{ ...first, categories: "---" }], "?category=---");
	const report = await run(file, { rest: "skip", decisions: [{ position: 1, action: "new" }] });
	expect({
		cards: (await stored()).length,
		failed: report.counts.failed,
		blocked: report.counts.skipped.blocked,
	}).toEqual({ cards: 0, failed: 0, blocked: 1 });
	expect(file.rows[0]).toMatchObject({
		reason: "wallet_tag_name",
		canImport: false,
		suggested: null,
	});
});

it("blocks all affected rows until only searchable categories are selected", async () => {
	const categories = "R&D、 --- 、---研發---";
	const rows = [
		{ ...first, categories },
		{ fn: "Other Example", categories },
	];
	const file = await stage(rows, "?allCategories=1");
	expect(walletPreviewSchema.parse(file)).toEqual(file);
	expect(file.summary.blocked).toBe(2);
	for (const row of file.rows) {
		expect(row).toMatchObject({
			canImport: false,
			suggested: null,
			reason: "wallet_tag_name",
			problems: [{ reason: "wallet_tag_name", field: "tags[1].name", name: "---" }],
		});
	}
	const blocked = await run(file, {
		rest: "skip",
		decisions: [
			{ position: 1, action: "draft" },
			{ position: 2, action: "new" },
		],
	});
	expect(blocked.counts).toMatchObject({ skipped: { blocked: 2 }, failed: 0 });
	expect(await stored()).toEqual([]);
	expect(await people()).toEqual([]);
	const valid = await stage(rows, "?category=R%26D&category=---研發---");
	expect(valid.summary.blocked).toBe(0);
	expect((await run(valid)).counts).toMatchObject({
		cardsWithContact: 1,
		contactsCreated: 1,
		failed: 0,
	});
	expect(await stored()).toHaveLength(1);
	for (const { id } of await people()) {
		const saved = await getPerson(runtime.ctx.db, id);
		expect(saved.tags.map((tag) => tag.name).sort()).toEqual(["---研發---", "R&D"]);
	}
});

it("leaves the imported draft on a failed confirmation, redacts unexpected errors and continues", async () => {
	const file = await stage([{ ...first, ...named }, { fn }]);
	const errors = vi.spyOn(runtime.ctx.log, "error");
	vi.spyOn(confirmation, "confirmCard").mockRejectedValueOnce(new Error(named.fn));
	const report = await run(file);
	expect(report.counts).toMatchObject({ failed: 1, cardsWithContact: 0, contactsCreated: 1 });
	expect(report.failed).toEqual([
		{
			position: 1,
			reason: "internal",
			step: "draft",
			message: "Card saved but confirmation failed",
			cardId: expect.any(String),
		},
	]);
	expect(errors.mock.calls).toEqual([["Could not import wallet row", { position: 1 }]]);
	expect(JSON.stringify(report)).not.toContain(named.fn);
	for (const { cardId, position } of report.failed) {
		expect.assert(cardId);
		expect(await cards.getCardDetail(runtime.ctx.db, cardId)).toMatchObject({
			status: "draft",
			personId: null,
			relationship: { note: namedNote },
			draft: file.rows[position - 1]?.draft,
		});
	}
	expect(await people()).toHaveLength(1);
});

it("checks both staged digests and detects a changed archive before saving anything", async () => {
	const file = await stage([{ ...first, displayImageFile }]);
	for (const [expectedRun, changed] of [front, crop].entries()) {
		const hash = hashes.sha256Hex;
		const spy = vi
			.spyOn(hashes, "sha256Hex")
			.mockImplementation((bytes) =>
				Buffer.from(bytes).equals(changed) ? "changed" : hash(bytes),
			);
		expect((await run(file, { ...suggested, expectedRun })).failed).toEqual([
			{
				position: 1,
				step: "unsaved",
				reason: "wallet_picture_changed",
				message: "Could not import this row",
			},
		]);
		spy.mockRestore();
	}
	const dir = (await readdir(runtime.dataDir)).find((name) =>
		name.startsWith(".my-network-wallet-"),
	);
	expect.assert(dir);
	const path = join(runtime.dataDir, dir, "upload");
	const bytes = await readFile(path);
	expect(bytes.indexOf(crop)).toBeGreaterThan(0);
	bytes[bytes.indexOf(crop)] = 0;
	await writeFile(path, bytes);
	expect((await run(file, { ...suggested, expectedRun: 2 })).failed).toMatchObject([
		{ reason: "wallet_picture_changed" },
	]);
	expect(await stored()).toEqual([]);
	expect(await people()).toEqual([]);
});

it("leaves a capture created during picture loading untouched", async () => {
	const file = await stage([first]);
	const create = cards.createCardWithDraft;
	vi.spyOn(cards, "createCardWithDraft").mockImplementationOnce(async (ctx, input, actor) => {
		await cards.createCard(ctx, { front, ...(input.clientKey && { clientKey: input.clientKey }) });
		return create(ctx, input, actor);
	});
	const report = await run(file);
	expect(report.counts.skipped.already_here).toBe(1);
	expect(await stored()).toMatchObject([{ person_id: null, draft_json: null, status: "draft" }]);
	expect(await people()).toEqual([]);
});

function gate() {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { resolve, promise };
}

it.each(["cancel", "shutdown"])(
	"finishes the current row on %s and resumes on the same storage",
	async (mode) => {
		const records = [{ fn: "x".repeat(501) }, { ...first, ...named }, { ...second, ...named }];
		const file = await stage(records);
		const entered = gate();
		const release = gate();
		const confirm = confirmation.confirmCard;
		vi.spyOn(confirmation, "confirmCard").mockImplementationOnce(async (...args) => {
			entered.resolve();
			await release.promise;
			return confirm(...args);
		});
		// Both the scheduled timer and the explicit deadline must be suspended,
		// including when a status request refreshes a running preview.
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const disconnect = new AbortController();
		const response = await client.request(url(file), { ...post(), signal: disconnect.signal });
		expect(response.status).toBe(202);
		disconnect.abort();
		await entered.promise;
		let closing: Promise<void> | undefined;
		try {
			expect(await stored()).toMatchObject([{ status: "draft", note: namedNote }]);
			await vi.advanceTimersByTimeAsync(3600001);
			now += 3600001;
			const current = await (await client.request(`${root}/preview`)).json();
			expect(walletPreviewSchema.parse(current)).toEqual(current);
			expect(current).toMatchObject({ token: file.token, digest: file.digest });
			expect(await status(file)).toMatchObject({
				state: "running",
				processed: 1,
				counts: { skipped: { blocked: 1 } },
			});
			await vi.advanceTimersByTimeAsync(3600001);
			vi.useRealTimers();
			expect((await client.request(url(file, "/rows"))).status).toBe(200);
			expect((await client.request(url(file, "/rows/2/picture"))).status).toBe(200);
			await refusal(await client.request(url(file), post()), 409, "wallet_applying");
			await refusal(
				await client.request(url(file, ""), { method: "DELETE" }),
				409,
				"wallet_applying",
			);
			await refusal(await upload([first]), 409, "wallet_applying");
			if (mode === "shutdown") {
				closing = runtime.close();
				expect(
					await Promise.race([
						closing.then(() => "closed"),
						new Promise((resolve) => setTimeout(() => resolve("waiting"), 30)),
					]),
				).toBe("waiting");
			} else {
				for (let i = 0; i < 2; i++)
					expect(
						await (await client.request(url(file), { method: "DELETE" })).json(),
					).toMatchObject({ state: "cancelling" });
			}
		} finally {
			vi.useRealTimers();
			release.resolve();
		}
		if (closing) {
			await closing;
			runtime = await runtime.reopen();
			client = await signedInApp(runtime);
			await refusal(await client.request(url(file)), 404, "wallet_missing");
		} else {
			expect(await finish(file, "cancelled")).toMatchObject({
				processed: 2,
				counts: { cardsWithContact: 1 },
			});
			expect(await (await client.request(url(file), { method: "DELETE" })).json()).toMatchObject({
				state: "cancelled",
			});
		}
		expect(await stored()).toMatchObject([{ status: "confirmed", note: namedNote }]);
		const next = closing ? await stage(records) : file;
		const rows = (await (await client.request(url(next, "/rows"))).json()) as FilePreview;
		expect(rows.rows.map((r) => r.status)).toEqual(["new", "alreadyHere", "new"]);
		expect(rows.rows.map((r) => r.suggested)).toEqual([null, null, "draft"]);
		const resumed = await run(next, { ...suggested, expectedRun: closing ? 0 : 1 });
		expect(resumed.counts).toMatchObject({ cardsWaiting: 1, skipped: { already_here: 1 } });
		expect(await people()).toHaveLength(1);
		now += 3599999;
		expect(await status(next)).toEqual(resumed);
		now += 3600000;
		await refusal(await client.request(url(next)), 404, "wallet_missing");
	},
);

it("does not start on a file being replaced", async () => {
	const file = await stage([first]);
	const entered = gate();
	const release = gate();
	const page = preview.walletPage;
	vi.spyOn(preview, "walletPage").mockImplementationOnce(async (...args) => {
		entered.resolve();
		await release.promise;
		return page(...args);
	});
	const next = upload([second]);
	await entered.promise;
	try {
		await refusal(await client.request(url(file), post()), 409, "wallet_busy");
	} finally {
		release.resolve();
	}
	expect((await next).status).toBe(200);
	expect(await stored()).toHaveLength(0);
});

it("checks 5001 decisions before doing work and accepts 5000", async () => {
	const file = await stage(Array(5000).fill({ fn }));
	const decisions = Array.from({ length: 5000 }, (_, i) => ({ position: i + 1, action: "skip" }));
	await refusal(
		await client.request(
			url(file),
			post({ rest: "skip", decisions: [...decisions, decisions[0]] }),
		),
		400,
		"wallet_decisions",
		{ size: 5001, limit: 5000 },
	);
	await start(file, { rest: "suggested", decisions });
	await new Promise<void>((resolve) => setImmediate(resolve));
	expect(await status(file)).toMatchObject({ state: "running" });
	expect(await finish(file)).toMatchObject({
		processed: 5000,
		counts: { skipped: { decision: 5000 } },
	});
	expect(await people()).toHaveLength(0);
});

it("imports 301 pictures, batches events, and caps each 201-row list at 200", async () => {
	const photos = Array.from({ length: 301 }, (_, i) => ({ fn, originalImageFile, timestamp: i }));
	const file = await stage([...photos, ...Array(402).fill({ fn })]);
	const decisions = [
		...Array.from({ length: 100 }, (_, i) => ({ position: i + 1, action: "new" })),
		...Array.from({ length: 201 }, (_, i) => ({
			position: i + 503,
			action: "merge",
			personId: newId(),
		})),
	];
	const events: string[] = [];
	runtime.ctx.events.subscribe((event) => events.push(event.type));
	const load = loadavg();
	const begin = performance.now();
	// Join the real import instead of repeatedly fetching and validating up to 600 rows.
	using apply = vi.spyOn(wallet, "applyWallet");
	await start(file, { rest: "suggested", decisions });
	expect(apply).toHaveBeenCalledOnce();
	await apply.mock.results[0]?.value;
	const report = await finish(file);
	expect(report.state).toBe("done");
	process.stdout.write(
		`Wallet ${runtime.ctx.dialect} 301 pictures + 402 contacts ${Math.round(performance.now() - begin)} ms, load ${load}\n`,
	);
	expect(report.counts).toMatchObject({
		cardsWithContact: 100,
		cardsWaiting: 201,
		undecided: 201,
		failed: 201,
	});
	for (const [list, first] of [
		[report.waiting, 101],
		[report.undecided, 302],
		[report.failed, 503],
	] as const)
		expect(list.map((r) => r.position)).toEqual(Array.from({ length: 200 }, (_, i) => i + first));
	expect(events).toEqual(["card", "job", "person", "card", "job", "card", "job", "card", "job"]);
	expect(await stored()).toHaveLength(301);
	expect(await people()).toHaveLength(100);
}, 300_000);

it("treats pictureless rows as contacts even when a client chose the same capture key", async () => {
	const file = await stage([{ fn }]);
	const key = file.rows[0]?.identity;
	expect.assert(key);
	await cards.createCard(runtime.ctx, { front, clientKey: key });
	const next = await stage([{ fn }, { fn, originalImageFile }]);
	expect(next.rows[1]).toMatchObject({ identity: key, status: "alreadyHere" });
	expect(next.rows[0]).toMatchObject({ status: "new", suggested: "new" });
	expect((await run(next)).counts.contactsCreated).toBe(1);
	const again = await stage([{ fn }]);
	expect(again.rows[0]).toMatchObject({ status: "new", suggested: "undecided" });
});

it("protects the first pictureless report when a legacy start is replayed after disconnect", async () => {
	const file = await stage([{ fn }]);
	const input = { rest: "skip", decisions: [{ position: 1, action: "new" }] };
	const disconnect = new AbortController();
	expect(
		(await client.request(url(file), { ...post(input), signal: disconnect.signal })).status,
	).toBe(202);
	disconnect.abort();
	const first = await finish(file);
	expect(first).toMatchObject({ run: 1, counts: { contactsCreated: 1 } });
	const replay = await client.request(url(file), post(input));
	expect.soft(await finish(file)).toEqual(first);
	expect.soft(await people()).toHaveLength(1);
	await refusal(replay, 409, "wallet_run");
});

it("binds explicit pictureless choices to the reviewed run including zero", async () => {
	const file = await stage([{ fn }]);
	const input = { rest: "skip", decisions: [{ position: 1, action: "new" }] };
	const first = await run(file, { ...input, expectedRun: 0 });
	expect(first).toMatchObject({ run: 1, counts: { contactsCreated: 1 } });
	for (const expectedRun of [0, 2]) {
		await refusal(
			await client.request(url(file), post({ ...input, expectedRun })),
			409,
			"wallet_run",
		);
	}
	await refusal(await client.request(url(file), post()), 409, "wallet_run");
	expect(await status(file)).toEqual(first);
	expect(await people()).toHaveLength(1);
	const next = { ...input, expectedRun: first.run };
	const second = await run(file, next);
	expect(second).toMatchObject({ run: 2, counts: { contactsCreated: 1 } });
	await refusal(await client.request(url(file), post(next)), 409, "wallet_run");
	expect(await status(file)).toEqual(second);
	expect(await people()).toHaveLength(2);
	expect(
		await runtime.ctx.db
			.selectFrom("auth_secret")
			.select("key")
			.where("key", "like", "maintenance:%")
			.execute(),
	).toEqual([]);
});

it("rejects malformed or mixed wallet run numbers before changing the preview", async () => {
	const file = await stage([{ fn }]);
	for (const expectedRun of [-1, 0.5, "0", null, false, Number.MAX_SAFE_INTEGER + 1])
		await refusal(
			await client.request(url(file), post({ ...suggested, expectedRun })),
			400,
			"wallet_request",
		);
	for (const expectedRun of [0, 1])
		await refusal(
			await client.request(
				url(file),
				post({ rest: "skip", decisions: [], expectedRun, retryRun: 1 }),
			),
			400,
			"wallet_request",
		);
	await refusal(
		await client.request(url(file), post({ ...suggested, expectedRun: Number.MAX_SAFE_INTEGER })),
		409,
		"wallet_run",
	);
	expect(await status(file)).toMatchObject({ state: "idle", run: 0 });
	expect(await people()).toHaveLength(0);
});

it("recognizes existing keys before skipping by decision", async () => {
	const file = await stage([first]);
	expect((await run(file)).counts.cardsWithContact).toBe(1);
	const report = await run(file, { expectedRun: 1, rest: "skip", decisions: [] });
	expect(report.counts.skipped).toMatchObject({ decision: 0, already_here: 1 });
	expect(await stored()).toHaveLength(1);
});

it("saves both paths at the field and item limits while keeping oversized neighbours out", async () => {
	const boundary = (n: number) => ({
		fn: "名".repeat(500 + n),
		nameEn: "a".repeat(500 + n),
		orgName: "紙".repeat(500 + n),
		companyEn: "b".repeat(500 + n),
		orgUnit: "部".repeat(500 + n),
		departmentEn: "c".repeat(500 + n),
		title: "職".repeat(500 + n),
		titleEn: "d".repeat(500 + n),
		phones: Array.from({ length: 100 + n }, (_, i) => ({
			type: "l".repeat(100 + n),
			value: String(i + 100).padEnd(2000 + n, "2"),
			ext: "1".repeat(20 + n),
		})),
		emails: Array.from({ length: 100 + n }, (_, i) => ({
			type: "home",
			value: `fake${i}@example.org`,
		})),
		categories: Array.from({ length: 200 + n }, (_, i) => String(i).padEnd(60 + n, "a")).join("、"),
	});
	const file = await stage(
		[
			{ ...boundary(0), originalImageFile },
			boundary(1),
			boundary(0),
			{ ...boundary(1), originalImageFile },
		],
		"?allCategories=1",
	);
	expect(file.rows.map((row) => row.canImport)).toEqual([true, false, true, false]);
	// An oversized row is refused before its fields are cleaned or weighed.
	expect(file.rows.map((row) => row.hasSubstance)).toEqual([true, false, true, false]);
	for (const row of file.rows.filter((row) => !row.canImport)) {
		expect(row.problems.length).toBeGreaterThan(210);
		for (const issue of row.problems) {
			expect.assert(issue.reason === "wallet_field_limit");
			expect(issue.actual).toBe(issue.limit + 1);
		}
	}
	const result = await run(file, {
		rest: "suggested",
		decisions: [{ position: 3, action: "new" }],
	});
	expect(result.counts).toMatchObject({
		cardsWithContact: 1,
		contactsCreated: 1,
		failed: 0,
		skipped: { blocked: 2 },
	});
	for (const row of await people()) {
		const saved = await getPerson(runtime.ctx.db, row.id);
		expect(saved.tags).toHaveLength(200);
		expect(saved.contacts).toHaveLength(100);
		expect(saved.identities[0]?.contacts).toHaveLength(100);
	}
});

it("keeps wallet counts without a person link and rejects a deleted merge target on reuse", async () => {
	const { ctx } = runtime;
	const { id } = await savePerson(
		ctx,
		null,
		{ edit: person({ latin: fn }), baseUpdatedAt: null },
		"owner",
	);
	const file = await stage([{ fn }]);
	expect(file.rows[0]?.candidates).toMatchObject([{ personId: id }]);
	const input = { rest: "skip", decisions: [{ action: "merge", position: 1, personId: id }] };
	const report = await run(file, input);
	expect(report.counts.contactsMerged).toBe(1);
	expect((await client.request(`/api/people/${id}`, { method: "DELETE" })).status).toBe(200);
	const rows = await (await client.request(url(file, "/rows"))).json();
	expect(rows).toMatchObject({ rows: [{ candidates: [] }] });
	expect(JSON.stringify(rows)).not.toContain(id);
	expect(await status(file)).toEqual(report);
	expect(JSON.stringify(report)).not.toContain(id);
	expect(await run(file, { ...input, expectedRun: report.run })).toMatchObject({
		counts: { contactsMerged: 0, contactsCreated: 0, failed: 1 },
		failed: [{ position: 1, reason: "not_found" }],
	});
	expect(await ctx.db.selectFrom("job").select("id").execute()).toEqual([]);
});

it("pages every mixed failure after 200 and retries only unsaved records", async () => {
	const privateName = "Test Fictional";
	const privateNote = "Synthetic note contents";
	const file = await stage([
		{ fn: "First Fictional" },
		...Array(199).fill({ fn }),
		{ ...first, fn: "Draft Fictional" },
		{
			...second,
			fn: privateName,
			nameEn: privateName,
			givenNameEn: "Test",
			surnameEn: "Fictional",
			note: privateNote,
		},
		{ fn: "Successful Fictional" },
		{ fn: "Last Fictional" },
	]);
	const decisions = Array.from({ length: 204 }, (_, i) => {
		const position = i + 1;
		return position >= 201 && position <= 203
			? { position, action: "new" }
			: { position, action: "merge", personId: newId() };
	});
	vi.spyOn(confirmation, "confirmCard").mockRejectedValueOnce(
		new AppError("conflict", fn, { details: { reason: fn, note: privateNote } }),
	);
	vi.spyOn(personEdits, "applyPersonEdit").mockRejectedValueOnce(new Error(privateName));
	const report = await run(file, { rest: "skip", decisions });
	expect(report.counts).toMatchObject({ failed: 203, contactsCreated: 1 });
	expect(report.failed).toHaveLength(200);
	const later = await client.request(`${url(file)}&cursor=200&run=1`);
	expect(later.status).toBe(200);
	const body = await later.json();
	const page = walletStatusSchema.parse(body);
	expect(page).toEqual(body);
	expect(JSON.stringify(body)).not.toContain(privateNote);
	expect(later.headers.get("cache-control")).toContain("no-store");
	expect(page.failed.map((row) => row.position)).toEqual([201, 202, 204]);
	expect(report).toMatchObject({ run: 1, nextFailureCursor: "200", unsaved: 201 });
	expect(report.failed[0]).toMatchObject({ position: 1, step: "unsaved", reason: "not_found" });
	expect(report.failed[199]).toMatchObject({ position: 200, step: "unsaved" });
	expect(page.failed).toMatchObject([
		{ position: 201, step: "draft", cardId: expect.any(String) },
		{ position: 202, step: "draft", cardId: expect.any(String) },
		{ position: 204, step: "unsaved", reason: "not_found" },
	]);
	expect(await people()).toHaveLength(1);
	expect(page.nextFailureCursor).toBeNull();
	const end = await client.request(`${url(file)}&cursor=203&run=1`);
	expect(end.status).toBe(200);
	expect(await end.json()).toEqual({ ...page, failureOffset: 203, failed: [] });
	expect(page.failed[0]?.reason).toBe("conflict");
	expect(JSON.stringify(page)).not.toContain(fn);
	expect(JSON.stringify(page)).not.toContain(privateName);
	for (const failure of page.failed.slice(0, 2)) {
		const card = (await stored()).find((c) => c.id === failure.cardId);
		expect(card?.status).toBe(failure.step);
	}
	for (const query of [
		"cursor=200",
		"cursor=200&run=0",
		"cursor=1e2&run=1",
		"cursor=0&run=1.0",
		"run=1",
		"cursor=-1&run=1",
		"cursor=204&run=1",
		"cursor=1&cursor=2&run=1",
		"cursor=1&run=1&run=2",
		"cursor=&run=1",
		"cursor=1.5&run=1",
	])
		await refusal(await client.request(`${url(file)}&${query}`), 400, "wallet_cursor");
	const rows = `${url(file, "/rows")}&only=unsaved`;
	await refusal(await client.request(rows), 400, "wallet_cursor");
	for (const offset of [0, 100, 200]) {
		const filtered = walletPageSchema.parse(
			await (await client.request(`${rows}&run=1&cursor=${offset}`)).json(),
		);
		expect(filtered.rows.map((r) => r.position)).toEqual(
			offset === 200 ? [204] : Array.from({ length: 100 }, (_, i) => i + offset + 1),
		);
		expect(filtered.nextCursor).toBe(offset === 200 ? null : String(offset + 100));
	}
	const retry = { rest: "skip", retryRun: 1, decisions: [{ position: 204, action: "new" }] };
	for (const retryRun of [0, -1, 1.5, "1", null])
		await refusal(
			await client.request(url(file), post({ ...retry, retryRun })),
			400,
			"wallet_request",
		);
	for (const invalid of [
		{ ...retry, rest: "suggested" },
		...[201, 202, 203].map((position) => ({
			...retry,
			decisions: [...retry.decisions, { position, action: "new" }],
		})),
	])
		await refusal(await client.request(url(file), post(invalid)), 400, "wallet_retry");
	expect(await status(file)).toEqual(report);
	const saved = await people();
	const next = await run(file, retry);
	expect(next).toMatchObject({
		run: 2,
		failed: [],
		unsaved: 0,
		nextFailureCursor: null,
		counts: { failed: 0, contactsCreated: 1 },
	});
	await refusal(await client.request(`${url(file)}&cursor=200&run=1`), 409, "wallet_run");
	await refusal(await client.request(`${rows}&run=1`), 409, "wallet_run");
	await refusal(await client.request(url(file), post(retry)), 409, "wallet_run");
	expect(await people()).toHaveLength(2);
	expect(await people()).toEqual(expect.arrayContaining(saved));
	expect(await stored()).toHaveLength(2);
	now += 3600000;
	await refusal(await client.request(`${url(file)}&cursor=0&run=2`), 404, "wallet_missing");
	expect(await people()).toHaveLength(2);
});

it("retains all 5000 failures until staging expires, including the last full page", async () => {
	const file = await stage(Array(5000).fill({ fn }));
	const decisions = Array.from({ length: 5000 }, (_, i) => ({ position: i + 1, action: "new" }));
	vi.spyOn(imports, "chooseOrganizations").mockImplementation(() => {
		throw new AppError("bad_request", fn, { details: { reason: fn.repeat(1000) } });
	});
	using apply = vi.spyOn(wallet, "applyWallet");
	await start(file, { rest: "skip", decisions });
	await apply.mock.results[0]?.value;
	const report = await finish(file);
	expect(report).toMatchObject({
		state: "done",
		processed: 5000,
		unsaved: 5000,
		counts: { failed: 5000 },
	});
	const last = await client.request(`${url(file)}&cursor=4800&run=1`);
	const page = walletStatusSchema.parse(await last.json());
	expect(page.nextFailureCursor).toBeNull();
	expect(page.failed).toEqual(
		Array.from({ length: 200 }, (_, i) => ({
			position: 4801 + i,
			step: "unsaved",
			reason: "bad_request",
			message: "Could not import this row",
		})),
	);
	expect(await people()).toEqual([]);
	expect(await (await client.request(url(file), { method: "DELETE" })).json()).toEqual(report);
	now += 3600000;
	await refusal(await client.request(`${url(file)}&cursor=4800&run=1`), 404, "wallet_missing");
});

it("rejects a stale unsaved page across a new run and clears it on discard", async () => {
	const file = await stage([first, { fn }]);
	const create = cards.createCardWithDraft;
	vi.spyOn(cards, "createCardWithDraft").mockRejectedValueOnce(new Error(fn));
	const report = await run(file);
	expect(report.failed).toEqual([
		{ position: 1, step: "unsaved", reason: "internal", message: "Could not import this row" },
	]);
	const urlRows = `${url(file, "/rows")}&only=unsaved&run=1`;
	const rows = walletPageSchema.parse(await (await client.request(urlRows)).json());
	expect(rows.rows).toMatchObject([{ position: 1, contactOnly: false, status: "new" }]);
	const entered = gate();
	const release = gate();
	const page = preview.walletPage;
	vi.spyOn(preview, "walletPage").mockImplementationOnce(async (...args) => {
		entered.resolve();
		await release.promise;
		return page(...args);
	});
	const old = client.request(urlRows);
	await entered.promise;
	const writing = gate();
	const finishWrite = gate();
	vi.spyOn(cards, "createCardWithDraft").mockImplementationOnce(async (...args) => {
		writing.resolve();
		await finishWrite.promise;
		return create(...args);
	});
	try {
		await start(file, { rest: "skip", retryRun: 1, decisions: [{ position: 1, action: "draft" }] });
		await writing.promise;
		release.resolve();
		await refusal(await old, 409, "wallet_run");
		await refusal(await client.request(urlRows.replace("run=1", "run=2")), 409, "wallet_applying");
		expect(await status(file)).toMatchObject({ run: 2, state: "running", failed: [], unsaved: 0 });
	} finally {
		release.resolve();
		finishWrite.resolve();
	}
	expect((await finish(file)).counts.cardsWaiting).toBe(1);
	expect((await client.request(url(file, ""), { method: "DELETE" })).status).toBe(204);
	await refusal(await client.request(urlRows), 404, "wallet_missing");
	expect(await people()).toHaveLength(1);
});

it("limits a cancelled import retry to unsaved rows and replaces their steps on the next failure", async () => {
	const file = await stage([{ fn: "Saved Fictional" }, first, { fn: "Unprocessed Fictional" }]);
	const entered = gate();
	const release = gate();
	vi.spyOn(cards, "createCardWithDraft").mockImplementationOnce(async () => {
		entered.resolve();
		await release.promise;
		throw new Error(fn);
	});
	await start(file);
	await entered.promise;
	try {
		const stop = await client.request(url(file), { method: "DELETE" });
		expect(await stop.json()).toMatchObject({ state: "cancelling", processed: 1 });
	} finally {
		release.resolve();
	}
	expect(await finish(file, "cancelled")).toMatchObject({
		run: 1,
		processed: 2,
		unsaved: 1,
		counts: { contactsCreated: 1, failed: 1 },
		failed: [{ position: 2, step: "unsaved" }],
	});
	const saved = await people();
	const rows = async (run: number) => {
		const response = await client.request(`${url(file, "/rows")}&only=unsaved&run=${run}`);
		expect(response.status).toBe(200);
		return walletPageSchema.parse(await response.json()).rows.map((row) => row.position);
	};
	expect(await rows(1)).toEqual([2]);
	await refusal(
		await client.request(url(file), post({ ...suggested, expectedRun: 0 })),
		409,
		"wallet_run",
	);
	expect(await rows(1)).toEqual([2]);
	const retry = (retryRun: number, position: number) => ({
		rest: "skip",
		retryRun,
		decisions: [{ position, action: "new" }],
	});
	for (const position of [1, 3])
		await refusal(await client.request(url(file), post(retry(1, position))), 400, "wallet_retry");
	vi.spyOn(confirmation, "confirmCard").mockRejectedValueOnce(new Error(fn));
	const secondRun = await run(file, retry(1, 2));
	expect(secondRun).toMatchObject({
		run: 2,
		unsaved: 0,
		counts: { failed: 1, skipped: { decision: 2 } },
		failed: [{ position: 2, step: "draft", cardId: expect.any(String) }],
	});
	expect(await rows(2)).toEqual([]);
	// A stale ordinary review cannot discard the retry report, even when it selects no rows.
	await refusal(
		await client.request(url(file), post({ rest: "skip", decisions: [], expectedRun: 1 })),
		409,
		"wallet_run",
	);
	await refusal(await client.request(url(file), post(retry(1, 2))), 409, "wallet_run");
	await refusal(await client.request(url(file), post(retry(2, 2))), 400, "wallet_retry");
	expect(await status(file)).toEqual(secondRun);
	expect(await people()).toEqual(saved);
	expect(await stored()).toMatchObject([{ id: secondRun.failed[0]?.cardId, status: "draft" }]);
});

it("does not hide a saved draft behind a later capture deletion error", async () => {
	const file = await stage([first]);
	vi.spyOn(confirmation, "confirmCard").mockRejectedValueOnce(
		new AppError("conflict", fn, { details: { reason: "capture_deleted" } }),
	);
	expect((await run(file)).failed).toMatchObject([
		{ position: 1, step: "draft", reason: "conflict" },
	]);
});
