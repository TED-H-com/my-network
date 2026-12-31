import { createWriteStream } from "node:fs";
import { join } from "node:path";
import QRCode from "qrcode";
import sharp from "sharp";
import { afterEach, beforeEach, expect, it } from "vitest";
import { cardContact, draft, draftIdentity, relationship } from "../../../test/helpers/drafts.ts";
import { embedding, ScriptedFaceEngine } from "../../../test/helpers/faces.ts";
import { signedInApp } from "../../../test/helpers/http.ts";
import {
	createTestRuntime,
	TEST_DIALECT,
	type TestRuntime,
} from "../../../test/helpers/runtime.ts";
import { Hold, readsTable, writesColumn } from "../../../test/helpers/staging.ts";
import { MOCK_API_KEY, startMockUpstream } from "../../../tools/mock-upstream/server.ts";
import { held } from "../../../tools/mock-upstream/testkit.ts";
import { cardDetailSchema, cardSummarySchema, DRAFT_LIMITS } from "../../shared/api.ts";
import type { CardDraft } from "../../shared/extraction.ts";
import { emptyExtraction } from "../../shared/extraction.ts";
import { fullFrameQuad } from "../../shared/geometry.ts";
import { createApiToken } from "../auth/tokens.ts";
import { migrateTo, migrateToLatest } from "../db/connect.ts";
import { claimJob, completeJob, type Job } from "../jobs/queue.ts";
import { restoreInstallationBackup, writeInstallationBackup } from "./backup.ts";
import { CARD_JOBS } from "./card-queue.ts";
import {
	adjustCardImage,
	createCard,
	createCardWithDraft,
	getCardDetail,
	loadCardRow,
	readWaitingCards,
	reprocessCard,
	resetCardDraft,
	saveCardDraft,
	setCardSide,
} from "./cards.ts";
import { confirmCard } from "./confirm.ts";
import { bytesToEmbedding } from "./faces.ts";
import { archiveCard, deleteCard, sweepUnreferencedBlobs } from "./lifecycle.ts";
import { refreshPersonSearch } from "./people-read.ts";
import { cardJobHandlers, createCardWork } from "./pipeline.ts";
import { saveAiSettings } from "./settings.ts";

let runtime: TestRuntime;
let engine: ScriptedFaceEngine;
let front: Buffer;
let supplied: Buffer;
const fields = draft({ latin: "Quartz Example" }, []);
const edited = draft({ latin: "Changed Example" }, []);
beforeEach(async () => {
	engine = new ScriptedFaceEngine();
	runtime = await createTestRuntime({}, { faces: engine });
	supplied = await sharp({ create: { width: 200, height: 200, channels: 3, background: "blue" } })
		.png()
		.toBuffer();
	front = await sharp({ create: { width: 400, height: 200, channels: 3, background: "red" } })
		.composite([{ input: supplied, left: 200, top: 0 }])
		.png()
		.toBuffer();
});
afterEach(async () => {
	await runtime.dispose();
});
async function drain() {
	const worker = createCardWork(runtime.ctx);
	try {
		await worker.idle();
	} finally {
		await worker.stop();
	}
}
function confirm(id: string, data: CardDraft, faceIds: string[] = []) {
	return confirmCard(
		runtime.ctx,
		id,
		{
			draft: data,
			personId: null,
			baseUpdatedAt: null,
			isSelf: false,
			relationship: relationship(),
			faceIds,
		},
		"owner",
	);
}
function form(data: CardDraft) {
	const body = new FormData();
	body.set("front", new File([new Uint8Array(front)], "front.png"));
	body.set("draft", JSON.stringify(data));
	return body;
}

it("upgrades populated 0009 in place and restores its native backup", async () => {
	const { ctx } = runtime;
	await ctx.withStaging(async (stage) => {
		await migrateToLatest(stage);
		const old = { ...ctx, db: stage.db, withSnapshot: stage.withSnapshot };
		const { id } = await createCard(old, { front });
		await saveCardDraft(old, id, fields);
		await migrateTo(stage, "0009_google_import");
		const before = await loadCardRow(stage.db, id);
		expect(before).not.toHaveProperty("import_draft_json");
		const path = join(runtime.dataDir, "old.zip");
		const { writeBackup } = await import("../backup/index.ts");
		await writeBackup(old, createWriteStream(path), {
			appVersion: "0.1.0",
			schemaVersion: "0009_google_import",
			createdAt: ctx.now(),
		});
		expect(await migrateToLatest(stage)).toEqual([
			"0010_card_import",
			"0011_card_search",
			"0012_name_parts",
			"0013_card_research",
			"0014_reading_compare",
			"0015_google_erasure_legacy",
		]);
		expect(await loadCardRow(stage.db, id)).toEqual({
			...before,
			search_text: "",
			import_draft_json: null,
			import_destination_json: null,
			replace_draft_hash: null,
		});
		await restoreInstallationBackup(ctx, path);
		expect(await ctx.db.selectFrom("card_research").selectAll().execute()).toEqual([]);
		expect(await loadCardRow(ctx.db, id)).toEqual({
			...before,
			search_text: "quartzexample",
			import_draft_json: null,
			import_destination_json: null,
			replace_draft_hash: null,
		});
	});
});

it("keeps the confirmed face when changing from an offset supplied crop to the full original", async () => {
	const { ctx } = runtime;
	const { id } = await createCardWithDraft(ctx, {
		front,
		draft: fields,
		cropped: { front: supplied },
	});
	const blue = { x: 40, y: 40, vector: embedding({ 1: 1 }) };
	engine.next(blue);
	await drain();
	const face = await ctx.db.selectFrom("face").selectAll().executeTakeFirstOrThrow();
	expect(bytesToEmbedding(face.embedding)[1]).toBe(1);
	const { personId } = await confirm(id, fields, [face.id]);
	// The old crop showed just the right half. Its x=40 becomes x=240.
	engine.next({ x: 40, y: 40, vector: embedding({ 2: 1 }) }, { ...blue, x: 240 });
	await adjustCardImage(ctx, id, "front", { quad: fullFrameQuad(400, 200), rotation: 0 }, "owner");
	await drain();
	const faces = await ctx.db.selectFrom("face").selectAll().orderBy("id").execute();
	expect(faces).toHaveLength(2);
	expect(
		faces
			.map((f) => ({
				x: JSON.parse(f.box_json).x,
				original: bytesToEmbedding(f.embedding)[1],
				assigned: f.person_id === personId,
			}))
			.sort((a, b) => a.x - b.x),
	).toEqual([
		{ x: 40, original: 0, assigned: false },
		{ x: 240, original: 1, assigned: true },
	]);
});

it("rejects a quote-heavy printed line that would overflow a backup row", async () => {
	const client = await signedInApp(runtime);
	const body = form({ ...fields, otherText: ['"'.repeat(8 * 1024 ** 2)] });
	const response = await client.request("/api/cards", { method: "POST", body });
	expect(response.status).toBe(400);
	expect(await response.text()).toContain("draft.otherText.0");
});

it("rejects 150000 printed lines and safely rebuilds search for a legacy list", async () => {
	const client = await signedInApp(runtime);
	const data = { ...fields, otherText: Array<string>(150000).fill("test") };
	const response = await client.request("/api/cards", { method: "POST", body: form(data) });
	expect(response.status).toBe(400);
	expect(await response.text()).toContain("draft.otherText");
	const { ctx } = runtime;
	const { id } = await createCardWithDraft(ctx, { front, draft: fields });
	const { personId } = await confirm(id, fields);
	data.otherText[149999] = "quartz";
	await ctx.db
		.updateTable("card")
		.set({ draft_json: JSON.stringify(data) })
		.where("id", "=", id)
		.execute();
	await refreshPersonSearch(ctx.db, personId);
	expect(
		(
			await ctx.db
				.selectFrom("person")
				.select("search_text")
				.where("id", "=", personId)
				.executeTakeFirstOrThrow()
		).search_text,
	).toContain("quartz");
});

it("rejects unknown JSON keys in the relationship part of a known card", async () => {
	const client = await signedInApp(runtime);
	const body = form(fields);
	body.set("relationship", JSON.stringify({ ...relationship(), notes: "Printed example" }));
	const response = await client.request("/api/cards", { method: "POST", body });
	expect(response.status).toBe(400);
	expect(await response.json()).toMatchObject({
		error: { code: "bad_request", message: expect.stringMatching(/relationship.*notes/) },
	});
	const relationshipWithTypo = { ...relationship(), notes: "Printed example" };
	await expect(
		createCardWithDraft(runtime.ctx, { front, draft: fields, relationship: relationshipWithTypo }),
	).rejects.toThrow(/relationship.*notes/);
	body.delete("draft");
	expect((await client.request("/api/cards", { method: "POST", body })).status).toBe(201);
});

it("reports a conflict when archive takes the writer before reset", async () => {
	const { ctx } = runtime;
	const { id } = await createCardWithDraft(ctx, { front, draft: fields });
	await saveCardDraft(ctx, id, edited);
	const hold = new Hold(writesColumn("card", "status"));
	const client = await signedInApp(runtime);
	const archive = archiveCard({ ...ctx, db: ctx.db.withPlugin(hold) }, id, "owner");
	await hold.reached;
	const pending = client.request(`/api/cards/${id}/draft`, { method: "DELETE" });
	hold.release();
	await archive;
	const response = await pending;
	expect(await getCardDetail(ctx.db, id)).toMatchObject({ status: "archived", draft: edited });
	expect(response.status).toBe(409);
});

it("erases the independent crop and both drafts after deletion and sweep", async () => {
	const { ctx } = runtime;
	const { id } = await createCardWithDraft(ctx, {
		front,
		draft: fields,
		cropped: { front: supplied },
		clientKey: "test-erasure-key",
	});
	await drain();
	await saveCardDraft(ctx, id, edited);
	await deleteCard(ctx, id, "owner");
	await sweepUnreferencedBlobs({ ...ctx, now: () => new Date(ctx.now().getTime() + 3600001) });
	for (const table of ["card", "card_image", "blob", "review_item"] as const)
		expect(await ctx.db.selectFrom(table).selectAll().execute()).toEqual([]);
	const { BACKUP_TABLES } = await import("../backup/index.ts");
	for (const table of BACKUP_TABLES) {
		const rows = await ctx.db.selectFrom(table.name).selectAll().execute();
		expect(JSON.stringify(rows), table.name).not.toMatch(/Quartz Example|Changed Example/);
	}
	expect(await ctx.db.selectFrom("capture_key").select("client_key").execute()).toEqual([
		{ client_key: "test-erasure-key" },
	]);
	await expect(resetCardDraft(ctx, id)).rejects.toMatchObject({ code: "not_found" });
});

const target = (mock: { url: string }) => ({
	provider: "openai-compatible" as const,
	baseUrl: mock.url,
});
async function withReader(
	test: (id: string, mock: Awaited<ReturnType<typeof startMockUpstream>>) => Promise<void>,
) {
	const { ctx } = runtime;
	const mock = await startMockUpstream();
	try {
		await saveAiSettings(ctx, {
			provider: "openai-compatible",
			model: "mock-gpt-small",
			baseUrl: mock.url,
			apiKey: MOCK_API_KEY,
		});
		const { id } = await createCardWithDraft(ctx, {
			front,
			draft: fields,
			cropped: { front: supplied },
		});
		await drain();
		expect(mock.control.requests).toHaveLength(0);
		await saveCardDraft(ctx, id, edited);
		await test(id, mock);
	} finally {
		await mock.close();
	}
}
it("keeps a reset made while the first provider call is in flight", async () => {
	await withReader(async (id, mock) => {
		const { ctx } = runtime;
		mock.control.enqueue({ value: emptyExtraction(), hold: "first" });
		await reprocessCard(ctx, id, { replaceDraft: true, base: edited, destination: target(mock) });
		const reading = drain();
		try {
			await held(mock.control, "first");
			await resetCardDraft(ctx, id);
		} finally {
			mock.control.release("first");
			await reading;
		}
		expect(mock.control.requests).toHaveLength(1);
		expect(await getCardDetail(ctx.db, id)).toMatchObject({
			draft: fields,
			draftSource: "import",
			extractionStatus: "done",
		});
	});
});

for (const action of ["reset", "save"] as const)
	it(`does not replace fields after concurrent ${action} based on a stale owner edit`, async () => {
		await withReader(async (id, mock) => {
			const { ctx } = runtime;
			mock.control.enqueue({ value: emptyExtraction() }, { value: emptyExtraction() });
			await reprocessCard(ctx, id, { replaceDraft: false, destination: target(mock) });
			await drain();
			expect(await getCardDetail(ctx.db, id)).toMatchObject({
				draft: edited,
				draftSource: "owner",
				extractionStatus: "done",
			});
			const read = new Hold(readsTable("card"));
			const write = new Hold(writesColumn("card", "draft_json"));
			const next = reprocessCard({ ...ctx, db: ctx.db.withPlugin(read) }, id, {
				replaceDraft: true,
				base: edited,
				destination: target(mock),
			});
			await read.reached;
			const other = { ...ctx, db: ctx.db.withPlugin(write) };
			const latest = action === "reset" ? fields : draft({ latin: "Newer Example" }, []);
			const saving =
				action === "reset" ? resetCardDraft(other, id) : saveCardDraft(other, id, latest, edited);
			try {
				// Neither the PostgreSQL row lock nor the SQLite writer may let this edit pass.
				expect(
					await Promise.race([
						write.reached.then(() => true),
						new Promise((resolve) => setTimeout(() => resolve(false), 200)),
					]),
				).toBe(false);
			} finally {
				read.release();
				write.release();
			}
			await Promise.all([next, saving]);
			expect((await getCardDetail(ctx.db, id)).draft).toEqual(latest);
			await drain();
			expect(mock.control.requests).toHaveLength(2);
			expect(await getCardDetail(ctx.db, id)).toMatchObject({
				draft: latest,
				draftSource: action === "reset" ? "import" : "owner",
				extractionStatus: "done",
			});
		});
	});

it("does not fall back to a QR outside the supplied crop after restore", async () => {
	const { ctx } = runtime;
	const qr = "mailto:outside@example.org";
	const original = await QRCode.toBuffer(qr, { width: 500 });
	const { id } = await createCardWithDraft(ctx, {
		front: original,
		draft: fields,
		cropped: { front: supplied },
	});
	const path = join(runtime.dataDir, "different.zip");
	await writeInstallationBackup(ctx, createWriteStream(path));
	const copy = await createTestRuntime({}, { faces: null });
	try {
		await restoreInstallationBackup(copy.ctx, path);
		const work = createCardWork(copy.ctx);
		try {
			await work.start();
			await work.idle();
		} finally {
			await work.stop();
		}
		const card = await getCardDetail(copy.ctx.db, id);
		expect(card.images[0]?.croppedSha).not.toEqual(card.images[0]?.originalSha);
		expect(card).toMatchObject({
			codes: [],
			draft: fields,
			processStatus: "ready",
			extractionStatus: "not_requested",
		});
	} finally {
		await copy.dispose();
	}
	await adjustCardImage(ctx, id, "front", { quad: fullFrameQuad(500, 500), rotation: 0 }, "owner");
	await drain();
	expect((await getCardDetail(ctx.db, id)).codes).toMatchObject([{ text: qr }]);
});

it("names every oversized printed field on import and save and preserves the exact limits", async () => {
	const client = await signedInApp(runtime);
	const mark = { path: "a".repeat(200), reason: "測".repeat(4000) };
	const at = {
		...fields,
		otherText: Array<string>(100).fill("a".repeat(4000)),
		uncertain: Array(100).fill(mark),
	};
	const response = await client.request("/api/cards", { method: "POST", body: form(at) });
	expect(response.status).toBe(201);
	const { id } = cardSummarySchema.parse(await response.json());
	const put = (data: CardDraft) =>
		client.request(`/api/cards/${id}/draft`, {
			method: "PUT",
			body: JSON.stringify({ draft: data }),
		});
	expect((await put({ ...at, person: edited.person })).status).toBe(200);
	for (const [field, patch] of [
		["otherText", { otherText: [...at.otherText, ""] }],
		["otherText.0", { otherText: ["a".repeat(4001)] }],
		["uncertain", { uncertain: [...at.uncertain, mark] }],
		["uncertain.0.path", { uncertain: [{ ...mark, path: `${mark.path}!` }] }],
		["uncertain.0.reason", { uncertain: [{ ...mark, reason: `${mark.reason}!` }] }],
		[
			"person.name.local",
			{ person: { ...fields.person, name: { latin: "", local: "文".repeat(501) } } },
		],
	] satisfies [string, Partial<CardDraft>][]) {
		const data = { ...fields, ...patch };
		for (const res of [
			await client.request("/api/cards", { method: "POST", body: form(data) }),
			await put(data),
		]) {
			expect(res.status, field).toBe(400);
			expect(await res.json()).toMatchObject({
				error: { message: expect.stringContaining(`draft.${field}`) },
			});
		}
		await expect(saveCardDraft(runtime.ctx, id, data)).rejects.toThrow(field);
	}
	expect((await getCardDetail(runtime.ctx.db, id)).draft).toEqual({ ...at, person: edited.person });
});

it("opens a legacy oversize draft, names the field on confirmation and accepts a shorter edit with its old base", async () => {
	const { ctx } = runtime;
	const { id } = await createCardWithDraft(ctx, { front, draft: fields });
	const old = { ...fields, otherText: ["a".repeat(4001)] };
	await ctx.db
		.updateTable("card")
		.set({ draft_json: JSON.stringify(old) })
		.where("id", "=", id)
		.execute();
	const client = await signedInApp(runtime);
	const path = `/api/cards/${id}`;
	expect(await (await client.request(path)).json()).toMatchObject({ draft: old });
	const response = await client.request(`${path}/confirm`, {
		method: "POST",
		body: JSON.stringify({
			draft: old,
			personId: null,
			baseUpdatedAt: null,
			isSelf: false,
			relationship: relationship(),
			faceIds: [],
		}),
	});
	expect(response.status).toBe(400);
	expect(await response.text()).toContain("draft.otherText.0");
	const reduced = { ...old, otherText: ["a".repeat(4000)] };
	expect(
		(
			await client.request(`${path}/draft`, {
				method: "PUT",
				body: JSON.stringify({ draft: reduced, base: old }),
			})
		).status,
	).toBe(200);
	await confirm(id, reduced);
	expect((await loadCardRow(ctx.db, id)).status).toBe("confirmed");
});

it("backs up and restores two distinct drafts at 4 MiB and refuses one more UTF-8 byte", async () => {
	const { ctx } = runtime;
	const contact = cardContact("address", '"'.repeat(2000), { valueLatin: '"'.repeat(2000) });
	const data = {
		...structuredClone(fields),
		identities: Array.from({ length: 6 }, () =>
			draftIdentity({}, [], { contacts: Array.from({ length: 100 }, () => ({ ...contact })) }),
		),
	};
	let excess = Buffer.byteLength(JSON.stringify(data)) - DRAFT_LIMITS.bytes;
	for (const role of data.identities)
		for (const row of role.contacts) {
			const n = Math.min(Math.ceil(excess / 2), 2000);
			row.value = row.value.slice(n);
			excess -= n * 2;
		}
	data.person.nickname = excess === -1 ? "a" : "";
	const other = structuredClone(data);
	other.person.name.latin = "鉛rtz Example";
	// Both names take the same number of UTF-8 bytes.
	expect(Buffer.byteLength(JSON.stringify(data))).toBe(4194304);
	expect(Buffer.byteLength(JSON.stringify(other))).toBe(4194304);
	const over = structuredClone(other);
	over.person.nickname += "!";
	await expect(createCardWithDraft(ctx, { front, draft: over })).rejects.toThrow(/draft.*4 MiB/);
	const client = await signedInApp(runtime);
	expect((await client.request("/api/cards", { method: "POST", body: form(over) })).status).toBe(
		400,
	);
	const response = await client.request("/api/cards", { method: "POST", body: form(data) });
	expect(response.status).toBe(201);
	const { id } = cardSummarySchema.parse(await response.json());
	const save = (draft: CardDraft) =>
		client.request(`/api/cards/${id}/draft`, {
			method: "PUT",
			body: JSON.stringify({ draft, base: data }),
		});
	const refused = await save(over);
	expect(refused.status).toBe(400);
	expect(await refused.json()).toMatchObject({
		error: { message: expect.stringContaining("draft"), details: { field: "draft" } },
	});
	expect((await save(other)).status).toBe(200);
	const path = join(runtime.dataDir, "limits.zip");
	await writeInstallationBackup(ctx, createWriteStream(path));
	const copy = await createTestRuntime();
	try {
		await restoreInstallationBackup(copy.ctx, path);
		expect((await getCardDetail(copy.ctx.db, id)).draft).toEqual(other);
		await resetCardDraft(copy.ctx, id);
		expect((await getCardDetail(copy.ctx.db, id)).draft).toEqual(data);
	} finally {
		await copy.dispose();
	}
}, 60000);

it("keeps unmatched claims on their thumbnails through a retake and another outline", async () => {
	const { ctx } = runtime;
	const { id } = await createCardWithDraft(ctx, {
		front,
		draft: fields,
		cropped: { front: supplied },
		corners: { front: fullFrameQuad(1, 1) },
	});
	const blue = { x: 40, y: 40, vector: embedding({ 1: 1 }) };
	engine.next(blue, { ...blue, x: 120 });
	await drain();
	const [claim, unclaimed] = await ctx.db.selectFrom("face").selectAll().orderBy("id").execute();
	if (!claim || !unclaimed) throw new Error("Missing faces");
	const { personId } = await confirm(id, fields, [claim.id]);
	engine.model = "new-model";
	engine.next(blue);
	await setCardSide(ctx, id, "front", front, "owner");
	await drain();
	async function check() {
		const rows = await ctx.db.selectFrom("face").selectAll().orderBy("id").execute();
		expect(rows).toHaveLength(2);
		expect(rows[0]).toMatchObject({
			id: claim?.id,
			person_id: personId,
			crop_sha: claim?.crop_sha,
			embedding: claim?.embedding,
			model: claim?.model,
		});
		expect(rows[1]?.person_id).toBeNull();
		expect(rows[1]?.id).not.toBe(unclaimed?.id);
		expect(
			await ctx.db.selectFrom("review_item").selectAll().where("status", "=", "open").execute(),
		).toEqual([]);
	}
	await check();
	const box = (await getCardDetail(ctx.db, id)).printedFaces.find((f) => f.id === claim.id)?.box;
	engine.model = claim.model;
	engine.next({ ...blue, vector: embedding({ 2: 1 }) });
	await adjustCardImage(ctx, id, "front", { quad: null, rotation: 180 }, "owner");
	await drain();
	await check();
	expect(
		(await getCardDetail(ctx.db, id)).printedFaces.find((f) => f.id === claim.id)?.box,
	).toEqual(box);
});

it("checks the destination and displayed base on submission for first and later reads", async () => {
	await withReader(async (id, mock) => {
		const { ctx } = runtime;
		const client = await signedInApp(runtime);
		const post = (options: unknown) =>
			client.request(`/api/cards/${id}/reprocess`, {
				method: "POST",
				body: JSON.stringify(options),
			});
		const destination = target(mock);
		for (const read of [1, 2]) {
			for (const wrong of [
				undefined,
				{ ...destination, provider: "gemini" },
				{ ...destination, baseUrl: `${destination.baseUrl}/different` },
			]) {
				const r = await post({ destination: wrong });
				expect(r.status).toBe(409);
				expect(await r.json()).toMatchObject({
					error: { details: { reason: "destination_changed" } },
				});
			}
			for (const base of [undefined, fields]) {
				const r = await post({ destination, replaceDraft: true, base });
				expect(r.status).toBe(409);
				expect(await r.json()).toMatchObject({ error: { details: { reason: "draft_changed" } } });
			}
			expect(mock.control.requests).toHaveLength(read - 1);
			mock.control.enqueue({ value: emptyExtraction() });
			expect((await post({ destination, replaceDraft: true, base: edited })).status).toBe(200);
			const job = await ctx.db
				.selectFrom("job")
				.select("payload_json")
				.where("kind", "=", "card.read")
				.where("status", "=", "queued")
				.executeTakeFirstOrThrow();
			expect(JSON.parse(job.payload_json)).toMatchObject({ destination });
			expect(job.payload_json).not.toContain(MOCK_API_KEY);
			await drain();
			expect(mock.control.requests).toHaveLength(read);
			expect((await getCardDetail(ctx.db, id)).draftSource).toBe(read === 1 ? "owner" : "ai");
		}
	});
});

it("withdraws approval if the endpoint changes before claim, during image loading or on automatic reread", async () => {
	await withReader(async (id, mock) => {
		const { ctx } = runtime;
		const destination = target(mock);
		const change = (url: string | null) =>
			saveAiSettings(ctx, {
				...destination,
				provider: url === null ? null : destination.provider,
				model: "mock-gpt-small",
				apiKey: MOCK_API_KEY,
				baseUrl: url,
			});
		const read = () => reprocessCard(ctx, id, { replaceDraft: false, destination });
		const check = async (count: number) => {
			expect(mock.control.requests).toHaveLength(count);
			expect(await getCardDetail(ctx.db, id)).toMatchObject({
				extractionStatus: "not_requested",
				draft: edited,
				extractionProvider: "",
				extractionModel: "",
			});
			expect((await loadCardRow(ctx.db, id)).import_destination_json).toBeNull();
			expect(await readWaitingCards(ctx, { includeFailed: true })).toBe(0);
		};
		const states: string[] = [];
		const unsubscribe = ctx.events.subscribe((e) => {
			if (e.type === "card" && e.cardId === id) states.push(e.type);
		});
		for (const url of [null, `${mock.url}/other`]) {
			await read();
			await change(url);
			states.length = 0;
			await drain();
			// A job whose destination is already stale never announces a running reading.
			expect(states).toEqual(["card"]);
			await check(0);
			await change(mock.url);
		}
		await read();
		unsubscribe();
		const hold = new Hold(readsTable("card_image"));
		const worker = createCardWork({ ...ctx, db: ctx.db.withPlugin(hold) });
		const pending = worker.idle();
		try {
			await hold.reached;
			await change(`${mock.url}/other`);
		} finally {
			hold.release();
			await pending;
			await worker.stop();
		}
		await check(0);
		await change(mock.url);
		mock.control.enqueue({ value: emptyExtraction() });
		await read();
		await drain();
		await setCardSide(ctx, id, "back", front, "owner");
		await change(`${mock.url}/other`);
		await drain();
		await check(1);
	});
});

it("updates a queued destination, preserves the newest approval across a running read and consumes replacement once", async () => {
	await withReader(async (id, mock) => {
		const { ctx } = runtime;
		const destination = target(mock);
		const read = (replaceDraft: boolean) =>
			reprocessCard(ctx, id, { replaceDraft, base: edited, destination });
		mock.control.enqueue(
			{ value: emptyExtraction() },
			{ value: emptyExtraction(), hold: "later" },
			{ value: emptyExtraction() },
		);
		await read(false);
		await drain();
		await read(true);
		await read(false);
		expect((await loadCardRow(ctx.db, id)).replace_draft_hash).toBeNull();
		// A second confirmation before claim updates the waiting job. It adds no second row.
		const waiting = await ctx.db
			.selectFrom("job")
			.select("id")
			.where("kind", "=", CARD_JOBS.read)
			.where("status", "in", ["queued", "running"])
			.execute();
		expect(waiting).toHaveLength(1);
		const pending = drain();
		try {
			await held(mock.control, "later");
			await read(true);
		} finally {
			mock.control.release("later");
			await pending;
		}
		expect(mock.control.requests).toHaveLength(3);
		expect(await getCardDetail(ctx.db, id)).toMatchObject({
			draftSource: "ai",
			extractionStatus: "done",
		});
		expect((await loadCardRow(ctx.db, id)).replace_draft_hash).toBeNull();
	});
});

it("keeps a newer edit when a replacement is already being read", async () => {
	await withReader(async (id, mock) => {
		const { ctx } = runtime;
		const destination = target(mock);
		mock.control.enqueue({ value: emptyExtraction() }, { value: emptyExtraction(), hold: "edit" });
		await reprocessCard(ctx, id, { replaceDraft: false, destination });
		await drain();
		await reprocessCard(ctx, id, { replaceDraft: true, base: edited, destination });
		const pending = drain();
		try {
			await held(mock.control, "edit");
			await saveCardDraft(ctx, id, fields, edited);
			await saveCardDraft(ctx, id, edited, fields);
		} finally {
			mock.control.release("edit");
			await pending;
		}
		expect((await getCardDetail(ctx.db, id)).draft).toEqual(edited);
	});
});

it.runIf(TEST_DIALECT === "sqlite")(
	"takes the SQLite writer before checking an introducer in a second runtime",
	async () => {
		const { ctx } = runtime;
		const { id } = await createCard(ctx, { front });
		const { personId } = await confirm(id, fields);
		const second = await createTestRuntime({}, { faces: null }, runtime.dataDir);
		const hold = new Hold(readsTable("person"));
		const capture = createCardWithDraft(
			{ ...ctx, db: ctx.db.withPlugin(hold) },
			{ front, draft: fields, relationship: relationship({ introducerPersonId: personId }) },
		);
		try {
			await hold.reached;
			// A deferred transaction lets the second runtime commit and strands the first in a stale snapshot.
			const { sql } = await import("kysely");
			await sql`pragma busy_timeout = 10`.execute(second.ctx.db);

			await expect(archiveCard(second.ctx, id, "owner")).rejects.toMatchObject({
				code: "SQLITE_BUSY",
			});
		} finally {
			hold.release();
			await capture;
			await second.close();
		}
	},
);

it("binds queued reads to the most recent confirmation and cancels replacement on a picture edit", async () => {
	await withReader(async (id, mock) => {
		const { ctx } = runtime;
		const destination = target(mock);
		const read = (replaceDraft: boolean) =>
			reprocessCard(ctx, id, { replaceDraft, base: edited, destination });
		mock.control.enqueue(
			{ value: emptyExtraction() },
			{ value: emptyExtraction() },
			{ value: emptyExtraction() },
		);
		await read(false);
		await drain();
		await read(false);
		await read(true);
		await drain();
		expect((await getCardDetail(ctx.db, id)).draftSource).toBe("ai");
		await saveCardDraft(ctx, id, edited);
		await read(true);
		await setCardSide(ctx, id, "back", front, "owner");
		await drain();
		expect((await getCardDetail(ctx.db, id)).draft).toEqual(edited);
		expect(mock.control.requests).toHaveLength(3);
	});
});

it("reconciles an authorized replacement from backup without changing the destination", async () => {
	await withReader(async (id, mock) => {
		const { ctx } = runtime;
		const destination = target(mock);
		mock.control.enqueue({ value: emptyExtraction() }, { value: emptyExtraction() });
		await reprocessCard(ctx, id, { replaceDraft: false, destination });
		await drain();
		await reprocessCard(ctx, id, { replaceDraft: true, base: edited, destination });
		const path = join(runtime.dataDir, "pending.zip");
		await writeInstallationBackup(ctx, createWriteStream(path));
		const copy = await createTestRuntime({
			MYNETWORK_AI_PROVIDER: destination.provider,
			MYNETWORK_AI_BASE_URL: mock.url,
			MYNETWORK_AI_MODEL: "mock-gpt-small",
			MYNETWORK_AI_API_KEY: MOCK_API_KEY,
		});
		try {
			await restoreInstallationBackup(copy.ctx, path);
			const work = createCardWork(copy.ctx);
			try {
				await work.start();
				await work.idle();
			} finally {
				await work.stop();
			}
			expect((await getCardDetail(copy.ctx.db, id)).draftSource).toBe("ai");
			expect(mock.control.requests).toHaveLength(2);
		} finally {
			await copy.dispose();
		}
	});
});

it("accepts a 2048-character endpoint, rejects longer URLs and keeps credential fields out of jobs", async () => {
	await withReader(async (id, mock) => {
		const { ctx } = runtime;
		const client = await signedInApp(runtime);
		const post = (destination: unknown) =>
			client.request(`/api/cards/${id}/reprocess`, {
				method: "POST",
				body: JSON.stringify({ destination }),
			});
		const at = { ...target(mock), baseUrl: `${mock.url}/`.padEnd(2048, "x") };
		await saveAiSettings(ctx, { ...at, apiKey: MOCK_API_KEY, model: "mock-gpt-small" });
		for (const baseUrl of [
			`${at.baseUrl}x`,
			`${mock.url}?key=test`,
			`${mock.url}#test`,
			mock.url.replace("//", "//test@"),
			mock.url.replace("//", "//:test@"),
			mock.url.replace("http:", "ftp:"),
			"not-a-url",
		]) {
			expect((await post({ ...at, baseUrl })).status).toBe(400);
		}
		expect((await post({ ...at, apiKey: MOCK_API_KEY })).status).toBe(400);
		expect((await post({ ...at, provider: "unknown" })).status).toBe(400);
		expect((await post(at)).status).toBe(200);
		const payload = await ctx.db
			.selectFrom("job")
			.select("payload_json")
			.where("kind", "=", "card.read")
			.executeTakeFirstOrThrow();
		expect(JSON.parse(payload.payload_json)).toEqual({ cardId: id, rev: 0, destination: at });
	});
});

it("does not release the original fields after a second reading, or a pending edit after archive", async () => {
	await withReader(async (id, mock) => {
		const { ctx } = runtime;
		const destination = target(mock);
		mock.control.enqueue({ value: emptyExtraction() }, { value: emptyExtraction() });
		await resetCardDraft(ctx, id);
		await reprocessCard(ctx, id, { replaceDraft: false, destination });
		await drain();
		await reprocessCard(ctx, id, { replaceDraft: true, base: fields, destination });
		await drain();
		expect((await getCardDetail(ctx.db, id)).draft).toEqual(fields);
		await saveCardDraft(ctx, id, edited);
		await reprocessCard(ctx, id, { replaceDraft: true, base: edited, destination });
		await archiveCard(ctx, id, "owner");
		expect((await loadCardRow(ctx.db, id)).replace_draft_hash).toBeNull();
	});
});

it("retains the draft before the newest replacing read finishes", async () => {
	await withReader(async (id, mock) => {
		const { ctx } = runtime;
		const destination = target(mock);
		mock.control.enqueue(
			{ value: emptyExtraction() },
			{ value: emptyExtraction(), hold: "one" },
			{ value: emptyExtraction(), hold: "two" },
		);
		await reprocessCard(ctx, id, { replaceDraft: false, destination });
		await drain();
		const replace = () => reprocessCard(ctx, id, { replaceDraft: true, base: edited, destination });
		await replace();
		const work = drain();
		try {
			await held(mock.control, "one");
			await replace();
			mock.control.release("one");
			await held(mock.control, "two");
			expect((await getCardDetail(ctx.db, id)).draft).toEqual(edited);
		} finally {
			mock.control.release("one");
			mock.control.release("two");
			await work;
		}
		expect((await getCardDetail(ctx.db, id)).draftSource).toBe("ai");
	});
});

async function runClaimedRead(ctx: TestRuntime["ctx"], claimed: Job) {
	const read = cardJobHandlers(ctx).reading[CARD_JOBS.read];
	expect.assert(read);
	return read(claimed.payload, {
		id: claimed.id,
		kind: claimed.kind,
		signal: new AbortController().signal,
		attempt: claimed.attempts,
		maxAttempts: claimed.maxAttempts,
	});
}

it.runIf(TEST_DIALECT === "postgres")(
	"keeps a waiting read locked until a second confirmation commits its replacement",
	async () => {
		await withReader(async (id, mock) => {
			const { ctx } = runtime;
			const destination = target(mock);
			await resetCardDraft(ctx, id);
			mock.control.enqueue({ value: emptyExtraction() }, { value: reading("Amber Example") });
			await reprocessCard(ctx, id, { replaceDraft: false, destination });
			await drain();
			expect((await getCardDetail(ctx.db, id)).extractionStatus).toBe("done");
			await saveCardDraft(ctx, id, edited, fields);
			await reprocessCard(ctx, id, { replaceDraft: false, destination });
			const waiting = await ctx.db
				.selectFrom("job")
				.select(["id", "payload_json"])
				.where("kind", "=", CARD_JOBS.read)
				.where("status", "=", "queued")
				.executeTakeFirstOrThrow();
			expect(JSON.parse(waiting.payload_json)).not.toHaveProperty("replaceVersion");

			const second = await createTestRuntime({}, { faces: null }, runtime.dataDir);
			try {
				const at = ctx.now().toISOString();
				const options = { workerId: "second", leaseMs: 30000, kinds: [CARD_JOBS.read] };
				const claim = () => claimJob(second.ctx, at, options);
				// Stop after requestRead sees the queued row but before it writes the new permission.
				const hold = new Hold(readsTable("job"));
				const confirmation = reprocessCard({ ...ctx, db: ctx.db.withPlugin(hold) }, id, {
					replaceDraft: true,
					base: edited,
					destination,
				});
				try {
					await hold.reached;
					expect(await claim()).toBeNull();
				} finally {
					hold.release();
					await confirmation;
				}
				const claimed = await claim();
				expect.assert(claimed);
				expect(claimed.id).toBe(waiting.id);
				const version = (await loadCardRow(ctx.db, id)).replace_draft_hash;
				expect(version).not.toBeNull();
				expect(claimed.payload).toMatchObject({ cardId: id, destination, replaceVersion: version });
				const result = await runClaimedRead(second.ctx, claimed);
				expect(await completeJob(second.ctx.db, at, claimed.id, options.workerId, result)).toBe(
					true,
				);
				expect(await getCardDetail(ctx.db, id)).toMatchObject({
					extractionStatus: "done",
					draftSource: "ai",
					draft: { person: { name: { latin: "Amber Example" } } },
				});
				expect(mock.control.requests).toHaveLength(2);
			} finally {
				await second.close();
			}
		});
	},
);

it("does not borrow another request's approval when a stale job has no destination", async () => {
	await withReader(async (id, mock) => {
		const { ctx } = runtime;
		const { enqueueRead } = await import("./card-queue.ts");
		await enqueueRead(ctx.db, ctx.now().toISOString(), id, 0);
		const claimed = await claimJob(ctx, ctx.now().toISOString(), {
			workerId: "first",
			leaseMs: 30000,
			kinds: ["card.read"],
		});
		expect.assert(claimed);
		await reprocessCard(ctx, id, { replaceDraft: false, destination: target(mock) });
		const result = await runClaimedRead(ctx, claimed);
		expect(result).toEqual({ skipped: "destination_changed" });
		expect((await loadCardRow(ctx.db, id)).import_destination_json).not.toBeNull();
		await completeJob(ctx.db, ctx.now().toISOString(), claimed.id, "first", result);
		mock.control.enqueue({ value: emptyExtraction() });
		await drain();
		expect(mock.control.requests).toHaveLength(1);
		expect((await getCardDetail(ctx.db, id)).extractionStatus).toBe("done");
	});
});

it("keeps replacement permission through a retry, then prevents a bulk retry going to another endpoint", async () => {
	await withReader(async (id, mock) => {
		const { ctx } = runtime;
		const destination = target(mock);
		mock.control.enqueue(
			{ value: emptyExtraction() },
			{ body: "malformed" },
			{ value: emptyExtraction() },
			{ status: 401 },
		);
		await reprocessCard(ctx, id, { replaceDraft: false, destination });
		await drain();
		await reprocessCard(ctx, id, { replaceDraft: true, base: edited, destination });
		const worker = createCardWork(ctx, { retryDelayMs: () => 0 });
		try {
			await worker.idle();
		} finally {
			await worker.stop();
		}
		expect((await getCardDetail(ctx.db, id)).draftSource).toBe("ai");
		await reprocessCard(ctx, id, { replaceDraft: false, destination });
		await drain();
		expect((await getCardDetail(ctx.db, id)).extractionStatus).toBe("failed");
		await saveAiSettings(ctx, {
			...destination,
			baseUrl: `${mock.url}/new`,
			apiKey: MOCK_API_KEY,
			model: "mock-gpt-small",
		});
		expect(await readWaitingCards(ctx, { includeFailed: true })).toBe(1);
		await drain();
		expect(mock.control.requests).toHaveLength(4);
		expect((await getCardDetail(ctx.db, id)).extractionStatus).toBe("not_requested");
	});
});

function reading(name: string) {
	const value = emptyExtraction();
	value.person.name.latin = name;
	value.otherText = ["Quartz line"];
	return value;
}

it("binds both imported reset choices to the reviewed draft and finished reading", async () => {
	await withReader(async (id, mock) => {
		const client = await signedInApp(runtime);
		const path = `/api/cards/${id}`;
		const detail = async () => cardDetailSchema.parse(await (await client.request(path)).json());
		const reset = (base: string, to = "") =>
			client.request(`${path}/draft?cardBase=${base}${to}`, { method: "DELETE" });
		const read = async (name: string) => {
			mock.control.enqueue({ value: reading(name) });
			await reprocessCard(runtime.ctx, id, { replaceDraft: false, destination: target(mock) });
			await drain();
			return detail();
		};
		const opened = await read("Amber Example");
		const latest = await read("Cobalt Example");
		expect(latest.draft).toEqual(opened.draft);
		expect((await reset(opened.cardBase, "&to=reading")).status).toBe(409);
		expect(await detail()).toEqual(latest);
		const corrected = draft({ latin: "Owner Example" }, []);
		await saveCardDraft(runtime.ctx, id, corrected, latest.draft);
		for (const to of ["", "&to=reading"])
			expect((await reset(latest.cardBase, to)).status).toBe(409);
		const saved = await detail();
		expect(saved.draft).toEqual(corrected);
		const adopted = cardDetailSchema.parse(
			await (await reset(saved.cardBase, "&to=reading")).json(),
		);
		expect(adopted.draft.person.name.latin).toBe("Cobalt Example");
		expect(await (await reset(adopted.cardBase)).json()).toMatchObject({ draft: fields });
		await drain();
		expect(mock.control.requests).toHaveLength(2);
	});
});

it("uses the stored reading like ordinary Reset and restores the exact supplied draft without another call", async () => {
	await withReader(async (id, mock) => {
		const { ctx } = runtime;
		const client = await signedInApp(runtime);
		const reset = (cardId: string, suffix = "") =>
			client.request(`/api/cards/${cardId}/draft${suffix}`, { method: "DELETE" });
		const usage = () => ctx.db.selectFrom("ai_usage").selectAll().orderBy("id").execute();
		await resetCardDraft(ctx, id);
		const original = (await loadCardRow(ctx.db, id)).draft_json;
		const value = reading("Amber Example");
		mock.control.enqueue({ value });
		await reprocessCard(ctx, id, { replaceDraft: false, destination: target(mock) });
		await drain();
		expect((await loadCardRow(ctx.db, id)).draft_json).toBe(original);
		const before = await usage();
		expect(before).toHaveLength(1);
		const response = await reset(id, "?to=reading");
		expect(response.status).toBe(200);
		const adopted = cardDetailSchema.parse(await response.json());
		expect(adopted).toMatchObject({
			id,
			draftSource: "ai",
			draft: { person: { name: { latin: "Amber Example" } } },
		});
		expect(await (await reset(id)).json()).toMatchObject({ draftSource: "import", draft: fields });
		expect((await loadCardRow(ctx.db, id)).draft_json).toBe(original);
		await drain();
		expect(mock.control.requests).toHaveLength(1);
		expect(await usage()).toEqual(before);

		mock.control.enqueue({ value });
		const ordinary = await createCard(ctx, { front });
		await drain();
		const both = await usage();
		expect(both).toHaveLength(2);
		for (const suffix of ["", "?to=reading"]) {
			await saveCardDraft(ctx, ordinary.id, edited);
			const result = await reset(ordinary.id, suffix);
			expect(result.status).toBe(200);
			expect(await result.json()).toMatchObject({
				draftSource: "ai",
				extraction: adopted.extraction,
				draft: adopted.draft,
			});
			expect((await getCardDetail(ctx.db, ordinary.id)).draft).toEqual(adopted.draft);
		}
		await drain();
		expect(mock.control.requests).toHaveLength(2);
		expect(await usage()).toEqual(both);
	});
});

it("refuses a missing reading without changing imported, QR-only or empty cards or publishing events", async () => {
	const { ctx } = runtime;
	const client = await signedInApp(runtime);
	const imported = await createCardWithDraft(ctx, { front, draft: fields });
	const qr = await createCard(ctx, {
		front: await QRCode.toBuffer("mailto:quartz@example.org", { width: 500 }),
	});
	const empty = await createCard(ctx, { front });
	await drain();
	expect((await getCardDetail(ctx.db, qr.id)).draftSource).toBe("qr");
	expect((await getCardDetail(ctx.db, empty.id)).draftSource).toBe("none");
	const events: unknown[] = [];
	const unsubscribe = ctx.events.subscribe((event) => events.push(event));
	try {
		for (const { id } of [imported, qr, empty]) {
			const before = await loadCardRow(ctx.db, id);
			const response = await client.request(`/api/cards/${id}/draft?to=reading`, {
				method: "DELETE",
			});
			expect(response.status).toBe(409);
			expect(await response.json()).toMatchObject({
				error: { code: "conflict", details: { reason: "no_reading" } },
			});
			expect(await loadCardRow(ctx.db, id)).toEqual(before);
		}
		expect(events).toEqual([]);
	} finally {
		unsubscribe();
	}
});

it("restricts the reading reset to the owner and a single valid to parameter on draft cards", async () => {
	await withReader(async (id, mock) => {
		const { ctx } = runtime;
		const client = await signedInApp(runtime);
		const path = `/api/cards/${id}/draft`;
		const method = "DELETE";
		mock.control.enqueue({ value: reading("Amber Example") });
		await reprocessCard(ctx, id, { replaceDraft: false, destination: target(mock) });
		await drain();
		const before = await loadCardRow(ctx.db, id);
		const { token } = await createApiToken(ctx.db, ctx.now().toISOString(), {
			name: "writer",
			scope: "write",
		});
		const denied = await client.anonymous(`${path}?to=reading`, {
			method,
			headers: { Authorization: `Bearer ${token}` },
		});
		expect(denied.status).toBe(403);
		for (const query of ["to=qr", "to=", "to=reading&to=qr", "to=reading&to=reading"]) {
			const response = await client.request(`${path}?${query}`, { method });
			expect(response.status).toBe(400);
			expect(await response.json()).toMatchObject({
				error: { code: "bad_request", message: expect.stringMatching(/\bto\b/) },
			});
		}
		expect(await loadCardRow(ctx.db, id)).toEqual(before);
		await confirm(id, edited);
		const use = () => client.request(`${path}?to=reading`, { method });
		expect((await use()).status).toBe(409);
		await archiveCard(ctx, id, "owner");
		expect((await loadCardRow(ctx.db, id)).status).toBe("archived");
		expect((await use()).status).toBe(409);
	});
});

it("uses the last finished reading while waiting or running and cancels an in-flight replacement", async () => {
	await withReader(async (id, mock) => {
		const { ctx } = runtime;
		const client = await signedInApp(runtime);
		const destination = target(mock);
		mock.control.enqueue(
			{ value: reading("Copper Example") },
			{ value: reading("Amber Example") },
			{ value: reading("Cobalt Example") },
			{ value: reading("Indigo Example"), hold: "replacement" },
		);
		await reprocessCard(ctx, id, { replaceDraft: false, destination });
		await drain();
		const use = async (status: string, latin: string) => {
			const result = await client.request(`/api/cards/${id}/draft?to=reading`, {
				method: "DELETE",
			});
			expect(result.status).toBe(200);
			expect(await result.json()).toMatchObject({
				extractionStatus: status,
				draftSource: "ai",
				draft: { person: { name: { latin } } },
			});
		};
		await reprocessCard(ctx, id, { replaceDraft: true, base: edited, destination });
		expect((await loadCardRow(ctx.db, id)).replace_draft_hash).not.toBeNull();
		await use("pending", "Copper Example");
		expect((await loadCardRow(ctx.db, id)).replace_draft_hash).toBeNull();
		await drain();
		expect(await getCardDetail(ctx.db, id)).toMatchObject({
			draft: { person: { name: { latin: "Copper Example" } } },
			extraction: { person: { name: { latin: "Amber Example" } } },
		});
		await saveCardDraft(ctx, id, edited);
		await reprocessCard(ctx, id, { replaceDraft: false, destination });
		await use("pending", "Amber Example");
		await drain();
		expect(await getCardDetail(ctx.db, id)).toMatchObject({
			draft: { person: { name: { latin: "Amber Example" } } },
			extraction: { person: { name: { latin: "Cobalt Example" } } },
		});
		await saveCardDraft(ctx, id, edited);
		await reprocessCard(ctx, id, { replaceDraft: true, base: edited, destination });
		const work = drain();
		try {
			await held(mock.control, "replacement");
			expect((await loadCardRow(ctx.db, id)).replace_draft_hash).not.toBeNull();
			await use("running", "Cobalt Example");
			expect((await loadCardRow(ctx.db, id)).replace_draft_hash).toBeNull();
		} finally {
			mock.control.release("replacement");
			await work;
		}
		expect(await getCardDetail(ctx.db, id)).toMatchObject({
			draftSource: "ai",
			draft: { person: { name: { latin: "Cobalt Example" } } },
			extraction: { person: { name: { latin: "Indigo Example" } } },
		});
		expect(mock.control.requests).toHaveLength(4);
	});
});

it("serializes reset with a draft save after reading the baseline", async () => {
	const { ctx } = runtime;
	const { id } = await createCardWithDraft(ctx, { front, draft: fields });
	await saveCardDraft(ctx, id, edited);
	await expectSerializedSave(id);
});

it("serializes using the stored reading with a draft save after taking the card lock", async () => {
	await withReader(async (id, mock) => {
		mock.control.enqueue({ value: reading("Amber Example") });
		await reprocessCard(runtime.ctx, id, { replaceDraft: false, destination: target(mock) });
		await drain();
		await expectSerializedSave(id, "reading");
	});
});

async function expectSerializedSave(id: string, to?: "reading") {
	const { ctx } = runtime;
	const hold = new Hold(readsTable("card"));
	const write = new Hold(writesColumn("card", "draft_json"));
	const reset = resetCardDraft({ ...ctx, db: ctx.db.withPlugin(hold) }, id, to);
	await hold.reached;
	const saved = saveCardDraft(
		{ ...ctx, db: ctx.db.withPlugin(write) },
		id,
		draft({ latin: "Latest Example" }, []),
	);
	try {
		expect(
			await Promise.race([
				write.reached.then(() => true),
				new Promise((resolve) => setTimeout(() => resolve(false), 200)),
			]),
		).toBe(false);
	} finally {
		hold.release();
		write.release();
		await Promise.all([saved, reset]);
	}
	expect((await getCardDetail(ctx.db, id)).draft.person.name.latin).toBe("Latest Example");
}
