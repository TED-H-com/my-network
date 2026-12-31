import { createWriteStream } from "node:fs";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";
import QRCode from "qrcode";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openPromise } from "yauzl";
import { cardContact, draft, draftIdentity, relationship } from "../../../test/helpers/drafts.ts";
import { signedInApp, type TestClient } from "../../../test/helpers/http.ts";
import { renderTestCard } from "../../../test/helpers/images.ts";
import { person } from "../../../test/helpers/people.ts";
import { createTestRuntime, type TestRuntime } from "../../../test/helpers/runtime.ts";
import { MOCK_API_KEY } from "../../../tools/mock-upstream/server.ts";
import { held, useMockUpstream } from "../../../tools/mock-upstream/testkit.ts";
import {
	aiLimitsSchema,
	cardDetailSchema,
	comparisonQueuedSchema,
	readingComparisonSchema,
} from "../../shared/api.ts";
import { editFromDetail } from "../../shared/edit.ts";
import { type CardDraft, emptyDraft, emptyExtraction } from "../../shared/extraction.ts";
import { newId } from "../../shared/ids.ts";
import { createApiToken } from "../auth/tokens.ts";
import { sha256Hex } from "../blobs/store.ts";
import type { AppContext } from "../context.ts";
import { createJobWorker } from "../jobs/worker.ts";
import { writeInstallationBackup } from "./backup.ts";
import {
	createCard,
	createCardWithDraft,
	reprocessCard,
	saveCardDraft,
	setCardSide,
} from "./cards.ts";
import { confirmCard, detachCard } from "./confirm.ts";
import { archiveCard, deleteCard, deletePerson } from "./lifecycle.ts";
import { mergePeople, undoMergePeople } from "./merge.ts";
import { getPerson, savePerson } from "./people.ts";
import { cardJobHandlers, createCardWork, reconcileCards } from "./pipeline.ts";
import { COMPARE_JOB, watchComparisonExpiry } from "./reading-compare.ts";
import { writeSetting } from "./settings.ts";

describe("saved card comparisons", () => {
	const mock = useMockUpstream();
	let runtime: TestRuntime;
	let ctx: AppContext;
	let client: TestClient;
	let clock: number;
	let front: Buffer;
	const path = "/api/cards/readings/compare";
	const saved = draft(
		{ local: "測試甲", latin: "Fable Example" },
		[
			draftIdentity(
				{ local: "範例社", latin: "Fable Studio" },
				[{ local: "編輯", latin: "Editor" }, { latin: "Writer" }],
				{
					isPrimary: true,
					department: { local: "圖文", latin: "Print" },
					contacts: [
						cardContact("phone", "+1 202 555 0123", { extension: "21" }),
						cardContact("email", "Ink@Example.org"),
						cardContact("address", "範例街甲", { valueLatin: "One Example Lane" }),
						cardContact("fax", "+1 202 555 0102"),
					],
				},
			),
		],
		{
			sharedContacts: [cardContact("website", "https://www.example.org/")],
			tags: [{ name: "Ink", category: "industry" }],
			otherText: ["Earlier slogan"],
		},
	);
	saved.person.nickname = "Quill";
	const answer = {
		...emptyExtraction(),
		person: { name: { local: "測試乙", latin: "Paper Example" }, reading: "Echo" },
		identities: [
			draftIdentity(
				{ local: "範例會", latin: "Paper Society" },
				[{ local: "作者", latin: "Author" }, { latin: "Artist" }],
				{
					organizationKind: "association",
					department: { local: "發行", latin: "Publishing" },
					contacts: [
						cardContact("email", "ink@example.org"),
						cardContact("phone", "+1 (202) 555-0123", { extension: "21" }),
						cardContact("address", "範例街乙", { valueLatin: "Two Example Lane", label: "Office" }),
						cardContact("line", "@paperexample"),
					],
				},
			),
		],
		sharedContacts: [
			cardContact("website", "example.org"),
			cardContact("email", "private-reading@example.org"),
		],
		suggestedTags: [{ name: "Print", category: "expertise" }],
		otherText: ["New slogan", "Extra"],
		uprightRotation: "90",
		uncertain: [{ path: "person.name.local", reason: "Light ink" }],
	};
	beforeEach(async () => {
		clock = Date.parse("2026-12-10T12:00:00Z");
		runtime = await createTestRuntime({}, { now: () => new Date(clock) });
		ctx = runtime.ctx;
		client = await signedInApp(runtime);
		front = await renderTestCard({ width: 480, height: 300, lines: ["Fable Example"] });
		enable();
		mock().control.defaultValue = answer;
	});
	afterEach(async () => {
		vi.restoreAllMocks();
		await runtime.dispose();
	});
	function enable() {
		ctx.config.ai = {
			provider: "openai-compatible",
			model: "mock-gpt-small",
			apiKey: MOCK_API_KEY,
			baseUrl: mock().url,
		};
	}
	async function capture() {
		return (await createCard(ctx, { front })).id;
	}
	async function confirm(cardId: string, personId: string | null = null, data: CardDraft = saved) {
		return (
			await confirmCard(
				ctx,
				cardId,
				{
					personId,
					baseUpdatedAt: null,
					draft: data,
					isSelf: false,
					faceIds: [],
					relationship: relationship(),
				},
				"owner",
			)
		).personId;
	}
	function post(cardIds: string[], headers?: Record<string, string>) {
		return client.request(path, {
			method: "POST",
			headers: { "Content-Type": "application/json", ...headers },
			body: JSON.stringify({ cardIds }),
		});
	}
	async function start(...cardIds: string[]) {
		const response = await post(cardIds);
		const json = await response.json();
		expect(response.status, JSON.stringify(json)).toBe(202);
		return `${path}/${comparisonQueuedSchema.parse(json).comparisonId}`;
	}
	async function poll(url: string) {
		const response = await client.request(url);
		expect(response.status).toBe(200);
		return readingComparisonSchema.parse(await response.json());
	}
	async function drain(all = false) {
		const work = all
			? createCardWork(ctx)
			: createJobWorker(ctx, cardJobHandlers(ctx).reading, { concurrency: 1 });
		try {
			await work.idle();
		} finally {
			await work.stop();
		}
	}
	const rows = () => ctx.db.selectFrom("reading_compare").selectAll().execute();
	const jobs = () => ctx.db.selectFrom("job").selectAll().where("kind", "=", COMPARE_JOB).execute();
	const usage = () => ctx.db.selectFrom("ai_usage").selectAll().execute();
	function limits(monthlyCalls: number | null, monthlyTokens: number | null = null) {
		return writeSetting(
			ctx.db,
			ctx.now().toISOString(),
			"aiLimits",
			aiLimitsSchema.parse({ monthlyCalls, monthlyTokens }),
		);
	}
	async function snapshot() {
		const tables = [
			"card",
			"card_image",
			"qr_payload",
			"face",
			"person_photo",
			"person",
			"identity",
			"identity_title",
			"organization",
			"contact_point",
			"card_identity",
			"person_tag",
			"tag",
			"review_item",
			"change_log",
			"blob",
		] as const;
		const result: Record<string, string[]> = {};
		for (const table of tables)
			result[table] = (await ctx.db.selectFrom(table).selectAll().execute())
				.map((row) => JSON.stringify(row))
				.sort();
		result.hashes = [];
		for (const { sha256 } of await ctx.db
			.selectFrom("blob")
			.select("sha256")
			.orderBy("sha256")
			.execute()) {
			result.hashes.push(sha256Hex(await ctx.blobs.get(sha256)));
		}
		return result;
	}
	it("compares a draft and only the linked roles, leaving all saved rows and picture hashes intact", async () => {
		mock().control.defaultValue = emptyExtraction();
		const id = await capture();
		const filed = await capture();
		await drain(true);
		await saveCardDraft(ctx, id, saved);
		const personId = await confirm(filed);
		const edit = editFromDetail(await getPerson(ctx.db, personId));
		edit.name.latin = "Edited Example";
		const role = edit.identities[0];
		if (!role) throw new Error("Missing role");
		role.department.latin = "Current";
		role.titles.push({ id: null, title: { local: "", latin: "Former" }, isCurrent: false });
		const retired = {
			...cardContact("email", "retired@example.org"),
			status: "retired" as const,
			isPrimary: false,
			id: null,
		};
		role.contacts.push(retired);
		edit.contacts.push({ ...retired, value: "retired-personal@example.org" });
		edit.identities.push({
			...role,
			id: null,
			isPrimary: false,
			department: { local: "", latin: "Unlinked" },
			titles: [],
			contacts: [],
			cardIds: [],
		});
		const updated = await savePerson(ctx, personId, { edit, baseUpdatedAt: null }, "owner");
		const before = await snapshot();
		expect(before.hashes?.length).toBeGreaterThan(1);
		mock().control.reset();
		mock().control.enqueue({ value: answer, hold: "first" }, { value: answer });
		const events: unknown[] = [];
		ctx.events.subscribe((e) => events.push(e));
		const url = await start(filed, id);
		expect(await poll(url)).toMatchObject({
			createdAt: ctx.now().toISOString(),
			items: [
				{
					cardId: filed,
					status: "queued",
					personId,
					baseUpdatedAt: updated.updatedAt,
					identityIds: [role.id],
				},
				{ cardId: id, status: "queued", base: saved },
			],
		});
		const done = drain();
		try {
			await held(mock().control, "first");
			expect((await poll(url)).items[0]?.status).toBe("running");
		} finally {
			mock().control.release("first");
			await done;
		}
		const [confirmed, unfiled] = (await poll(url)).items;
		expect(confirmed).toMatchObject({ status: "done", baseUpdatedAt: updated.updatedAt });
		expect(confirmed?.differences).toContainEqual({
			path: "person.name.latin",
			saved: "Edited Example",
			read: "Paper Example",
		});
		expect(confirmed?.differences).toContainEqual({
			path: "identities[0].department.latin",
			saved: "Current",
			read: "Publishing",
		});
		expect(JSON.stringify(confirmed)).not.toContain("Unlinked");
		expect(JSON.stringify(confirmed)).not.toContain("Former");
		expect(JSON.stringify(confirmed)).not.toContain("retired");
		expect(unfiled).toMatchObject({ status: "done", base: saved, uncertain: answer.uncertain });
		const diff = Object.fromEntries(
			(unfiled?.differences ?? []).map((d) => [d.path, [d.saved, d.read]]),
		);
		expect(diff).toEqual({
			"person.name.local": ["測試甲", "測試乙"],
			"person.name.latin": ["Fable Example", "Paper Example"],
			"person.reading": ["", "Echo"],
			"person.nickname": ["Quill", ""],
			"identities[0].organization.local": ["範例社", "範例會"],
			"identities[0].organization.latin": ["Fable Studio", "Paper Society"],
			"identities[0].organizationKind": ["company", "association"],
			"identities[0].department.local": ["圖文", "發行"],
			"identities[0].department.latin": ["Print", "Publishing"],
			"identities[0].titles[0].local": ["編輯", "作者"],
			"identities[0].titles[0].latin": ["Editor", "Author"],
			"identities[0].titles[1].latin": ["Writer", "Artist"],
			"identities[0].contacts[2].label": ["", "Office"],
			"identities[0].contacts[2].value": ["範例街甲", "範例街乙"],
			"identities[0].contacts[2].valueLatin": ["One Example Lane", "Two Example Lane"],
			"identities[0].contacts[3].kind": ["fax", ""],
			"identities[0].contacts[3].value": ["+1 202 555 0102", ""],
			"identities[0].contacts[4].kind": ["", "line"],
			"identities[0].contacts[4].value": ["", "@paperexample"],
			"sharedContacts[1].kind": ["", "email"],
			"sharedContacts[1].value": ["", "private-reading@example.org"],
			"tags[0].name": ["Ink", "Print"],
			"tags[0].category": ["industry", "expertise"],
			"otherText[0]": ["Earlier slogan", "New slogan"],
			"otherText[1]": ["", "Extra"],
		});
		expect(await snapshot()).toEqual(before);
		expect(mock().control.requests).toHaveLength(2);
		expect(events).toContainEqual({ type: "job" });
		for (const cardId of [filed, id]) expect(events).toContainEqual({ type: "card", cardId });
		for (const text of [JSON.stringify(events), JSON.stringify(await jobs())]) {
			expect(text).not.toContain(MOCK_API_KEY);
			expect(text).not.toContain("private-reading");
		}
		const changed = draft({ latin: "Later Example" }, []);
		await saveCardDraft(ctx, id, changed);
		expect((await poll(url)).items[1]?.base).toEqual(changed);
		const put = (url: string, body: unknown) =>
			client.request(url, {
				method: "PUT",
				body: JSON.stringify(body),
				headers: { "Content-Type": "application/json" },
			});
		expect(
			(
				await put(`/api/cards/${id}/draft`, {
					draft: draft({ latin: "Conflict" }, []),
					base: unfiled?.base,
				})
			).status,
		).toBe(409);
		await savePerson(
			ctx,
			personId,
			{ edit: { ...editFromDetail(updated), nickname: "Newer" }, baseUpdatedAt: updated.updatedAt },
			"owner",
		);
		expect(
			(await put(`/api/people/${personId}`, { edit, baseUpdatedAt: confirmed?.baseUpdatedAt }))
				.status,
		).toBe(409);
		expect((await poll(url)).items[0]?.baseUpdatedAt).not.toBe(updated.updatedAt);
	});

	it("accepts six in request order, metering one card_read each at the exact call limit", async () => {
		const ids = Array.from({ length: 6 }, () => capture());
		const cards = (await Promise.all(ids)).reverse();
		await limits(6);
		const url = await start(...cards);
		await drain();
		expect((await poll(url)).items.map((i) => [i.cardId, i.status])).toEqual(
			cards.map((id) => [id, "done"]),
		);
		expect(mock().control.requests).toHaveLength(6);
		expect((await usage()).map((row) => row.purpose)).toEqual(Array(6).fill("card_read"));
		expect((await jobs()).every((job) => job.max_attempts === 1)).toBe(true);
	});

	it("refuses zero, seven, duplicates and malformed IDs before scheduling anything", async () => {
		const id = await capture();
		for (const ids of [
			[],
			Array.from({ length: 7 }, () => newId()),
			[id, id],
			["x"],
			[`${id}\0`],
		]) {
			const response = await post(ids);
			expect(response.status).toBe(400);
			expect(await response.json()).toMatchObject({ error: { code: "bad_request" } });
		}
		expect(await jobs()).toEqual([]);
	});
	it("refuses a whole batch for missing, archived, back-only or unapproved cards", async () => {
		const ready = await capture();
		const other = (await createCard(ctx, { front, back: front })).id;
		const imported = (await createCardWithDraft(ctx, { front, draft: saved })).id;
		const refused = async (id: string, status: number, code: string, details?: object) => {
			const response = await post([ready, id]);
			expect(response.status).toBe(status);
			expect(await response.json()).toMatchObject({ error: { code, ...(details && { details }) } });
			expect(await jobs()).toEqual([]);
			expect(await rows()).toEqual([]);
		};
		await refused(newId(), 404, "not_found");
		await refused(imported, 409, "conflict", { reason: "not_requested" });
		await ctx.db
			.updateTable("card")
			.set({ extraction_status: "skipped" })
			.where("id", "=", imported)
			.execute();
		await refused(imported, 409, "conflict", { reason: "destination_changed" });
		await ctx.db
			.updateTable("card")
			.set({ import_destination_json: "{" })
			.where("id", "=", imported)
			.execute();
		await refused(imported, 409, "conflict", { reason: "destination_changed" });
		await ctx.db
			.updateTable("card")
			.set({
				import_destination_json: JSON.stringify({
					provider: "openai-compatible",
					baseUrl: `${mock().url}/elsewhere`,
				}),
			})
			.where("id", "=", imported)
			.execute();
		await refused(imported, 409, "conflict", { reason: "destination_changed" });
		await ctx.db
			.deleteFrom("card_image")
			.where("card_id", "=", other)
			.where("side", "=", "front")
			.execute();
		await refused(other, 400, "bad_request", { field: "front" });
		await archiveCard(ctx, ready, "owner");
		expect((await post([ready])).status).toBe(409);
		expect(await jobs()).toEqual([]);
		expect(mock().control.requests).toHaveLength(0);
	});
	it("checks actual front bytes and refuses a replacement during the storage check", async () => {
		const id = await capture();
		const other = (
			await createCard(ctx, { front: await renderTestCard({ lines: ["Replacement Example"] }) })
		).id;
		const next = await ctx.db
			.selectFrom("card_image")
			.select("original_sha")
			.where("card_id", "=", other)
			.executeTakeFirstOrThrow();
		const check = vi.spyOn(ctx.blobs, "exists");
		check.mockResolvedValueOnce(false);
		expect((await post([id])).status).toBe(404);
		check.mockImplementationOnce(async () => {
			await ctx.db.updateTable("card_image").set(next).where("card_id", "=", id).execute();
			return true;
		});
		expect((await post([id])).status).toBe(409);
		expect(await jobs()).toEqual([]);
		expect(mock().control.requests).toHaveLength(0);
	});

	it("requires a configured provider and validates key, model and endpoint without calling", async () => {
		const id = await capture();
		for (const [provider, model, apiKey, baseUrl, details] of [
			[null, null, null, null, { reason: "no_provider" }],
			["openai", "mock-gpt-small", null, mock().url, { missing: "apiKey" }],
			["openai-compatible", "", null, mock().url, { missing: "model" }],
			["openai-compatible", "mock-gpt-small", null, null, { missing: "baseUrl" }],
		] as const) {
			ctx.config.ai = { provider, model, apiKey, baseUrl };
			const response = await post([id]);
			expect(response.status).toBe(409);
			expect(await response.json()).toMatchObject({ error: { code: "not_configured", details } });
		}
		expect(await jobs()).toEqual([]);
		expect(mock().control.requests).toHaveLength(0);
	});
	it("checks monthly calls and tokens for the whole set before queuing and again at dispatch", async () => {
		const a = await capture(),
			b = await capture();
		for (const which of ["calls", "tokens"]) {
			await limits(which === "calls" ? 1 : null, which === "tokens" ? 1 : null);
			const response = await post([a, b]);
			expect(response.status).toBe(429);
			expect(await jobs()).toEqual([]);
			expect(await rows()).toEqual([]);
			expect(await response.json()).toMatchObject({
				error: {
					code: "quota_exceeded",
					message: expect.stringContaining("Not enough AI quota left this month for 2 cards"),
					details: { which, usage: 0, limit: 1, selectedCards: 2, resetsAt: expect.any(String) },
				},
			});
		}
		await limits(0);
		expect(await (await post([a])).json()).toEqual({
			error: {
				code: "quota_exceeded",
				message: expect.stringMatching(/^Monthly AI limit reached .*try again after/),
				details: { which: "calls", usage: 0, limit: 0, resetsAt: expect.any(String) },
			},
		});
		await limits(2);
		const url = await start(a, b);
		await limits(0);
		await drain();
		expect((await poll(url)).items.map((i) => i.reason)).toEqual([
			"quota_exceeded",
			"quota_exceeded",
		]);
		expect(mock().control.requests).toHaveLength(0);
		expect(await usage()).toEqual([]);
	});

	it("uses the card detail read policy but restricts spending to same-origin owner sessions", async () => {
		const id = await capture();
		const method = "POST";
		const body = JSON.stringify({ cardIds: [id] });
		const token = async (scope: "read" | "write") =>
			"Bearer " +
			(await createApiToken(ctx.db, ctx.now().toISOString(), { scope, name: scope })).token;
		const reader = await token("read");
		const writer = await token("write");
		expect((await client.anonymous(path, { method, body })).status).toBe(401);
		for (const authorization of [reader, writer]) {
			expect((await post([id], { authorization })).status).toBe(403);
		}
		for (const site of ["same-site", "cross-site"]) {
			const headers = { "sec-fetch-site": site };
			expect((await post([id], headers)).status).toBe(403);
			expect(await (await post([id], { ...headers, authorization: writer })).json()).toMatchObject({
				error: { details: { reason: "cross_site" } },
			});
		}
		expect(await jobs()).toEqual([]);
		const url = await start(id);
		await drain();
		expect((await client.anonymous(url)).status).toBe(401);
		for (const authorization of [reader, writer]) {
			const response = await client.anonymous(url, { headers: { authorization } });
			expect(response.status).toBe(200);
			expect(await response.text()).toContain("private-reading@example.org");
		}
		for (const site of ["same-site", "cross-site"]) {
			expect((await client.request(url, { headers: { "sec-fetch-site": site } })).status).toBe(403);
		}
		expect((await client.request(`${path}/${newId()}`)).status).toBe(404);
		expect((await client.request(`${url}%00`)).status).toBe(404);
	});

	it.each(["refused", "accepted", "revoked"])(
		"keeps an owner draft through picture preparation when replacement is %s",
		async (outcome) => {
			const id = await capture();
			await saveCardDraft(ctx, id, saved);
			await reprocessCard(ctx, id, { replaceDraft: true, base: saved });
			if (outcome === "revoked") await reprocessCard(ctx, id, { replaceDraft: false });
			const rejected = outcome === "refused";
			const value = rejected ? { ...answer, otherText: ["字".repeat(1001)] } : answer;
			mock().control.enqueue({ value });
			await drain(true);
			const detail = cardDetailSchema.parse(
				await (await client.request(`/api/cards/${id}`)).json(),
			);
			expect(detail.extractionStatus).toBe(rejected ? "failed" : "done");
			if (outcome === "accepted") {
				expect(detail.draftSource).toBe("ai");
				expect(detail.draft.person.name).toEqual(answer.person.name);
			} else {
				expect(detail.draftSource).toBe("owner");
				expect(detail.draft).toEqual(saved);
			}
			expect(mock().control.requests).toHaveLength(1);
		},
	);

	it("refuses first, late and comparison answers once without changing saved content or Review", async () => {
		const { control } = mock();
		const raw = { ...answer, otherText: ["乙".repeat(1001)] };
		const text = "mailto:kept@example.org";
		const { id } = await createCard(ctx, { front: await QRCode.toBuffer(text, { width: 720 }) });
		async function content() {
			const all = await snapshot();
			// The job updates status, diagnostics and the timestamp even when no content changes.
			all.card =
				all.card?.map((line) => {
					const row = JSON.parse(line);
					for (const key of [
						"updated_at",
						"extraction_status",
						"extraction_error",
						"extraction_provider",
						"extraction_model",
					])
						delete row[key];
					return JSON.stringify(row);
				}) ?? [];
			return all;
		}
		const detail = async () =>
			cardDetailSchema.parse(await (await client.request(`/api/cards/${id}`)).json());
		async function refused(hold: string, prepare = false, edit = false) {
			control.enqueue({ value: raw, hold });
			const work = drain(prepare);
			let before: Awaited<ReturnType<typeof content>>;
			try {
				await held(control, hold);
				if (edit) await saveCardDraft(ctx, id, saved);
				before = await content();
			} finally {
				control.release(hold);
				await work;
			}
			expect(await content()).toEqual(before);
			expect(await detail()).toMatchObject({
				extractionStatus: "failed",
				extractionError: "upstream_failed/too_long: otherText > 1000",
				codes: [{ text }],
			});
		}
		await refused("first", true);
		expect((await detail()).draft.sharedContacts[0]?.value).toBe("kept@example.org");
		expect((await detail()).extraction).toBeNull();
		control.enqueue({ value: emptyExtraction() });
		await reprocessCard(ctx, id, { replaceDraft: false });
		await drain();
		expect((await detail()).extractionStatus).toBe("done");
		await reprocessCard(ctx, id, { replaceDraft: false });
		await refused("late", false, true);
		const previous = await content();
		control.enqueue({ value: raw });
		await reprocessCard(ctx, id, { replaceDraft: true, base: saved });
		await drain();
		expect(await content()).toEqual(previous);
		expect((await detail()).draft).toEqual(saved);

		const before = await snapshot();
		control.enqueue({ value: raw });
		const url = await start(id);
		await drain();
		expect((await poll(url)).items).toEqual([
			{
				cardId: id,
				base: saved,
				status: "failed",
				reason: "too_long",
				details: { field: "otherText", limit: 1000 },
			},
		]);
		expect((await rows())[0]?.reading_json).toBeNull();
		expect(await snapshot()).toEqual(before);
		expect(before.review_item).toEqual([]);
		expect(control.requests).toHaveLength(5);
		const attempts = await ctx.db
			.selectFrom("job")
			.select(["status", "attempts"])
			.where("kind", "=", "card.read")
			.execute();
		expect(attempts.filter((row) => row.status === "failed")).toEqual(
			Array(3).fill({ status: "failed", attempts: 1 }),
		);
		const charges = await usage();
		expect(charges).toHaveLength(5);
		expect(charges.every((row) => row.purpose === "card_read" && row.outcome === "ok")).toBe(true);
		expect(charges.map((row) => [row.input_tokens, row.output_tokens]).sort()).toEqual(
			control.requests.map((req) => [req.usage?.inputTokens, req.usage?.outputTokens]).sort(),
		);
	});

	it("shows the whole omitted structured QR locally, at reset, after reading and in comparison", async () => {
		ctx.config.ai = { provider: null, model: null, apiKey: null, baseUrl: null };
		const text = `MECARD:N:${"A".repeat(501)};EMAIL:discard@example.org;;`;
		const other = "mailto:kept@example.org";
		const picture = (code: string) => QRCode.toBuffer(code, { width: 720 });
		const { id } = await createCard(ctx, {
			front: await picture(text),
			back: await picture(other),
		});
		await drain(true);
		const path = `/api/cards/${id}`;
		const detail = async () => cardDetailSchema.parse(await (await client.request(path)).json());
		const local = await detail();
		const omitted = [
			{
				codeId: local.codes.find((code) => code.text === text)?.id,
				reason: "field_too_long",
				field: "name",
				limit: 500,
			},
		];
		expect(omitted[0]?.codeId).toBeTruthy();
		for (const card of [
			local,
			cardDetailSchema.parse(
				await (await client.request(`${path}/draft`, { method: "DELETE" })).json(),
			),
		]) {
			expect(card.omittedQrCodes).toEqual(omitted);
			expect(card.draft).toEqual({
				...emptyDraft(),
				sharedContacts: [cardContact("email", "kept@example.org", { label: "QR" })],
			});
		}
		expect(await usage()).toEqual([]);
		enable();
		async function checkPrompt(hold: string) {
			const { control } = mock();
			control.enqueue({ hold, value: answer });
			const work = drain();
			try {
				await held(control, hold);
				const body = JSON.stringify(control.requests.find((req) => req.hold === hold)?.body);
				expect(body).toContain("kept@example.org");
				expect(body).not.toContain("discard@example.org");
				expect(body).not.toContain(`name: ${"A".repeat(80)}`);
			} finally {
				control.release(hold);
				await work;
			}
		}
		await reprocessCard(ctx, id, { replaceDraft: false });
		await checkPrompt("normal");
		const read = await detail();
		expect(read.codes).toEqual(local.codes);
		expect(read.extraction?.omittedQrCodes).toEqual(omitted);
		expect(read.draft.person.name).toEqual(answer.person.name);
		expect(read.draft.sharedContacts.at(-1)?.value).toBe("kept@example.org");
		const url = await start(id);
		await checkPrompt("compare");
		expect((await poll(url)).items[0]?.omittedQrCodes).toEqual(omitted);
		expect(mock().control.requests).toHaveLength(2);

		const retake = `MECARD:N:${"B".repeat(501)};;`;
		await setCardSide(ctx, id, "front", await picture(retake), "owner");
		mock().control.enqueue({ value: { ...answer, otherText: ["乙".repeat(1001)] } });
		await drain(true);
		const changed = await detail();
		expect(changed.extractionStatus).toBe("failed");
		expect(changed.extraction?.omittedQrCodes).toEqual(omitted);
		const codeId = changed.codes.find((code) => code.text === retake)?.id;
		expect(codeId).toBeTruthy();
		expect(changed.omittedQrCodes).toEqual([{ ...omitted[0], codeId }]);
	});

	it("keeps a reset blank draft unclaimed when its next reading is refused", async () => {
		ctx.config.ai = { provider: null, model: null, apiKey: null, baseUrl: null };
		const id = await capture();
		await drain(true);
		await saveCardDraft(ctx, id, saved);
		const reset = await client.request(`/api/cards/${id}/draft`, { method: "DELETE" });
		expect(cardDetailSchema.parse(await reset.json())).toMatchObject({
			draft: emptyDraft(),
			draftSource: "none",
		});
		enable();
		mock().control.enqueue({ value: { ...answer, otherText: ["乙".repeat(1001)] } });
		await reprocessCard(ctx, id, { replaceDraft: false });
		await drain();
		const card = await client.request(`/api/cards/${id}`);
		expect(cardDetailSchema.parse(await card.json())).toMatchObject({
			extractionStatus: "failed",
			draft: emptyDraft(),
			draftSource: "none",
		});
	});

	it("leaves oversized plain QR text out of local draft preparation and reset without billing", async () => {
		ctx.config.ai = { provider: null, model: null, apiKey: null, baseUrl: null };
		const text = `${"d".repeat(499)}🌿`;
		const { id } = await createCard(ctx, { front: await QRCode.toBuffer(text, { width: 720 }) });
		await drain(true);
		const path = `/api/cards/${id}`;
		for (const response of [
			await client.request(path),
			await client.request(`${path}/draft`, { method: "DELETE" }),
		]) {
			const detail = cardDetailSchema.parse(await response.json());
			expect(detail.codes.map((code) => code.text)).toEqual([text]);
			expect(detail.draftSource).toBe("none");
			expect(detail.draft).toEqual(emptyDraft());
		}
		expect(mock().control.requests).toHaveLength(0);
		expect(await usage()).toEqual([]);
	});

	it("sends only complete plain QR text on first, late and multi-card comparison readings", async () => {
		const exact = `${"a".repeat(498)}🌿`;
		const oversized = ["b".repeat(501), `${"c".repeat(499)}🌿`];
		const omissions = [];
		const picture = (text: string) => QRCode.toBuffer(text, { width: 720 });
		const ids: string[] = [];
		const detail = async (id: string) =>
			cardDetailSchema.parse(await (await client.request(`/api/cards/${id}`)).json());
		const { control } = mock();
		async function read(names: string[], editId?: string, prepare = false) {
			control.enqueue(...names.map((hold) => ({ value: answer, hold })));
			const work = drain(prepare);
			const pending = new Set(names);
			try {
				for (const name of names) {
					await held(control, name);
					const sent = JSON.stringify(control.requests.find((req) => req.hold === name)?.body);
					expect(sent).toContain(`text: ${exact}`);
					expect(sent).not.toContain("omittedQrCodes");
					expect(sent).not.toContain("b".repeat(40));
					expect(sent).not.toContain("c".repeat(40));
					if (editId) await saveCardDraft(ctx, editId, saved);
					control.release(name);
					pending.delete(name);
				}
			} finally {
				for (const name of pending) control.release(name);
				await work;
			}
		}
		async function checkCalls(count: number) {
			expect(control.requests).toHaveLength(count);
			expect((await usage()).map((row) => [row.purpose, row.outcome])).toEqual(
				Array(count).fill(["card_read", "ok"]),
			);
		}
		for (const text of oversized) {
			const { id } = await createCard(ctx, {
				front: await picture(exact),
				back: await picture(text),
			});
			ids.push(id);
			await read([`first-${id}`], undefined, true);
			const first = await detail(id);
			expect(first.codes.map((code) => code.text)).toEqual([exact, text]);
			expect(first.draftSource).toBe("ai");
			const omitted = [{ codeId: first.codes[1]?.id, reason: "text_too_long", limit: 500 }];
			omissions.push(omitted);
			expect(first.extraction?.omittedQrCodes).toEqual(omitted);
			await checkCalls(ids.length * 2 - 1);

			await reprocessCard(ctx, id, { replaceDraft: false });
			await read([`late-${id}`], id);
			const late = await detail(id);
			expect(late.draft).toEqual(saved);
			expect(late.codes).toEqual(first.codes);
			expect(late.extraction?.omittedQrCodes).toEqual(omitted);
			await checkCalls(ids.length * 2);
		}
		const before = await snapshot();
		const url = await start(...ids);
		await read(ids);
		const { items } = await poll(url);
		expect(items.map((item) => item.status)).toEqual(["done", "done"]);
		expect(items.map((item) => item.omittedQrCodes)).toEqual(omissions);
		await checkCalls(6);
		expect(await snapshot()).toEqual(before);
	});

	it("reuses the ordinary two-sided request with stored codes, without granting an imported card permission", async () => {
		const back = await renderTestCard({ width: 480, height: 300, lines: ["Fable back"] });
		const { id } = await createCardWithDraft(ctx, {
			front,
			back,
			draft: saved,
			cropped: { front, back },
		});
		await drain(true);
		expect(mock().control.requests).toHaveLength(0);
		const image = await ctx.db
			.selectFrom("card_image")
			.select("id")
			.where("side", "=", "front")
			.executeTakeFirstOrThrow();
		await ctx.db
			.insertInto("qr_payload")
			.values({
				id: newId(),
				card_image_id: image.id,
				format: "QR_CODE",
				kind: "url",
				text: "https://qr.example.org/",
				created_at: ctx.now().toISOString(),
			})
			.execute();
		mock().control.enqueue(
			{ value: emptyExtraction(), hold: "normal" },
			{ value: answer, hold: "again" },
		);
		async function requestBody(name: string) {
			const work = drain();
			try {
				await held(mock().control, name);
				const record = mock().control.requests.find((req) => req.hold === name);
				expect(record?.imageCount).toBe(2);
				expect(JSON.stringify(record?.body)).toContain("qr.example.org");
				return record?.body;
			} finally {
				mock().control.release(name);
				await work;
			}
		}
		await reprocessCard(ctx, id, {
			replaceDraft: false,
			destination: { provider: "openai-compatible", baseUrl: mock().url },
		});
		const body = await requestBody("normal");
		const detail = cardDetailSchema.parse(await (await client.request(`/api/cards/${id}`)).json());
		expect(detail.extraction).not.toHaveProperty("omittedQrCodes");
		const before = await snapshot();
		const url = await start(id);
		expect(await requestBody("again")).toEqual(body);
		expect((await poll(url)).items[0]?.status).toBe("done");
		expect(await snapshot()).toEqual(before);
	});

	it("keeps a provider failure local to one item and reports both completions", async () => {
		const a = await capture(),
			b = await capture();
		mock().control.enqueue({ status: 401 }, { value: answer });
		const events: string[] = [];
		ctx.events.subscribe((event) => {
			if (event.type === "card") events.push(event.cardId);
		});
		const url = await start(a, b);
		await drain();
		expect((await poll(url)).items).toMatchObject([
			{ cardId: a, status: "failed", reason: "auth" },
			{ cardId: b, status: "done" },
		]);
		expect(events.sort()).toEqual([a, b].sort());
		expect((await usage()).map((row) => row.outcome).sort()).toEqual(["error", "ok"]);
	});
	it("pins the provider before claim and rechecks the destination after picture loading", async () => {
		const id = await capture();
		const before = await start(id);
		ctx.config.ai.baseUrl = `${mock().url}/changed`;
		const get = vi.spyOn(ctx.blobs, "get");
		await drain();
		expect(get).not.toHaveBeenCalled();
		expect((await poll(before)).items[0]).toMatchObject({
			status: "failed",
			reason: "destination_changed",
		});
		enable();
		const second = await start(id);
		get.mockRestore();
		const original = ctx.blobs.get.bind(ctx.blobs);
		vi.spyOn(ctx.blobs, "get").mockImplementationOnce(async (sha) => {
			const bytes = await original(sha);
			ctx.config.ai.baseUrl = `${mock().url}/changed`;
			return bytes;
		});
		await drain();
		expect((await poll(second)).items[0]).toMatchObject({
			status: "failed",
			reason: "destination_changed",
		});
		expect(mock().control.requests).toHaveLength(0);
		expect(await usage()).toEqual([]);
	});

	it("rechecks permission after loading and rejects an archived or revised card before a call", async () => {
		const a = await capture(),
			b = await capture(),
			c = await capture();
		const url = await start(a, b, c);
		await archiveCard(ctx, b, "owner");
		await ctx.db.updateTable("card").set({ image_rev: 1 }).where("id", "=", c).execute();
		const original = ctx.blobs.get.bind(ctx.blobs);
		vi.spyOn(ctx.blobs, "get").mockImplementationOnce(async (sha) => {
			const bytes = await original(sha);
			await ctx.db
				.updateTable("card")
				.set({ extraction_status: "not_requested" })
				.where("id", "=", a)
				.execute();
			return bytes;
		});
		await drain();
		expect(mock().control.requests).toHaveLength(0);
		expect((await poll(url)).items).toEqual(
			[a, b, c].map((cardId) => ({ cardId, status: "stale" })),
		);
	});

	it("discards an in-flight result after deletion and erases completed results on card or person deletion", async () => {
		const a = await capture(),
			b = await capture(),
			c = await capture();
		const personId = await confirm(b);
		mock().control.enqueue({ hold: "erase", value: answer });
		const url = await start(a, b, c);
		const done = drain();
		try {
			await held(mock().control, "erase");
			await deleteCard(ctx, a, "owner");
		} finally {
			mock().control.release("erase");
			await done;
		}
		expect((await rows()).map((row) => row.card_id).sort()).toEqual([b, c].sort());
		expect((await poll(url)).items.map((i) => i.status)).toEqual(["stale", "done", "done"]);
		await deleteCard(ctx, c, "owner");
		expect((await rows()).map((row) => row.card_id)).toEqual([b]);
		await deletePerson(ctx, personId, { deleteCards: false }, "owner");
		expect(await rows()).toEqual([]);
		expect(await ctx.db.selectFrom("card").select(["id", "status"]).execute()).toEqual([
			{ id: b, status: "draft" },
		]);
		expect((await poll(url)).items).toEqual(
			[a, b, c].map((cardId) => ({ cardId, status: "stale" })),
		);
	});

	it("invalidates at confirmation and detachment even for a same-clock re-confirmation to the same contact", async () => {
		const id = await capture();
		const personId = (
			await savePerson(
				ctx,
				null,
				{ edit: person({ latin: "Existing Example" }), baseUpdatedAt: null },
				"owner",
			)
		).id;
		const first = await start(id);
		await drain();
		await confirm(id, personId);
		expect(await rows()).toEqual([]);
		expect((await poll(first)).items).toEqual([{ cardId: id, status: "stale" }]);
		const second = await start(id);
		await drain();
		expect((await poll(second)).items[0]?.status).toBe("done");
		await detachCard(ctx, id, { removeAdded: false }, "owner");
		expect(await rows()).toEqual([]);
		await confirm(id, personId, draft({ latin: "Existing Example" }, []));
		expect((await poll(second)).items).toEqual([{ cardId: id, status: "stale" }]);
	});
	it("erases readings on reassignment and undo, including a round trip to the original person", async () => {
		const id = await capture();
		const merged = await confirm(id);
		const kept = (
			await savePerson(
				ctx,
				null,
				{ edit: person({ latin: "Kept Example" }), baseUpdatedAt: null },
				"owner",
			)
		).id;
		const first = await start(id);
		await drain();
		await mergePeople(ctx, kept, merged, "owner");
		expect(await rows()).toEqual([]);
		expect((await poll(first)).items).toEqual([{ cardId: id, status: "stale" }]);
		const second = await start(id);
		await drain();
		expect((await poll(second)).items[0]?.personId).toBe(kept);
		await undoMergePeople(ctx, merged, "owner");
		expect(await rows()).toEqual([]);
		for (const url of [first, second])
			expect((await poll(url)).items).toEqual([{ cardId: id, status: "stale" }]);
	});

	it("excludes an actual reading from every native backup entry and expires at exactly 24 hours", async () => {
		const url = await start(await capture());
		await drain();
		expect(JSON.stringify(await rows())).toContain("private-reading@example.org");
		const file = join(runtime.dataDir, "comparison.zip");
		await writeInstallationBackup(ctx, createWriteStream(file));
		const zip = await openPromise(file);
		for await (const entry of zip.eachEntry()) {
			expect(["data/job.ndjson", "data/reading_compare.ndjson"]).not.toContain(entry.fileName);
			expect(
				(await buffer(await zip.openReadStreamPromise(entry))).includes(
					"private-reading@example.org",
				),
			).toBe(false);
		}
		clock += 86_399_999;
		await reconcileCards(ctx);
		expect((await poll(url)).items[0]?.status).toBe("done");
		clock++;
		expect((await client.request(url)).status).toBe(404);
		expect(await rows()).toEqual([]);
		expect(await jobs()).toEqual([]);
	});
	it("prunes expired work on startup without polling, and never dispatches an expired claim", async () => {
		await start(await capture());
		clock += 86_400_000;
		await drain();
		expect(mock().control.requests).toHaveLength(0);
		await reconcileCards(ctx, "startup");
		expect(await rows()).toEqual([]);
		expect(await jobs()).toEqual([]);
	});
	it("removes idle results at the worker deadline even without polling or reconciliation", async () => {
		await start(await capture());
		await drain();
		clock += 86_399_980;
		const stop = watchComparisonExpiry(ctx);
		try {
			await new Promise((resolve) => setTimeout(resolve, 10));
			clock += 20;
			await vi.waitFor(async () => expect(await rows()).toEqual([]));
		} finally {
			await stop();
		}
	});

	it("times out a held provider request independently of the next reading", async () => {
		const a = await capture(),
			b = await capture();
		const url = await start(a, b);
		mock().control.enqueue({ value: answer, hold: "deadline" }, { value: answer });
		const timers = vi.spyOn(globalThis, "setTimeout");
		const done = drain();
		try {
			await held(mock().control, "deadline");
			const timeout = timers.mock.calls.find(([, ms]) => ms === 120_000);
			if (!timeout) throw new Error("No card reading deadline");
			timeout[0]();
		} finally {
			mock().control.release("deadline");
			await done;
		}
		expect((await poll(url)).items).toMatchObject([
			{ status: "failed", reason: "upstream_timeout" },
			{ status: "done" },
		]);
		expect(await usage()).toHaveLength(2);
	});

	it("keeps extensions, both scripts and added roles separate while matching reordered details", async () => {
		const id = await capture();
		const phone = cardContact("phone", "+1 202 555 0111");
		const mail = cardContact("email", "a@example.org");
		const address = cardContact("address", "範例路甲");
		await saveCardDraft(
			ctx,
			id,
			draft({ latin: "Ink Example" }, [], {
				sharedContacts: [mail, phone, address, cardContact("email", "b@example.org")],
			}),
		);
		mock().control.defaultValue = {
			...emptyExtraction(),
			person: { name: { latin: "Ink Example", local: "" }, reading: "" },
			sharedContacts: [
				cardContact("email", "B@EXAMPLE.ORG"),
				{ ...address, valueLatin: "Example Road" },
				{ ...phone, extension: "12" },
				mail,
			],
			identities: [draftIdentity({ latin: "New Example" }, [{ local: "編輯" }])],
		};
		const url = await start(id);
		await drain();
		expect((await poll(url)).items[0]?.differences).toEqual([
			{ path: "identities[0].organization.latin", saved: "", read: "New Example" },
			{ path: "identities[0].organizationKind", saved: "", read: "company" },
			{ path: "identities[0].titles[0].local", saved: "", read: "編輯" },
			{ path: "sharedContacts[1].extension", saved: "", read: "12" },
			{ path: "sharedContacts[2].valueLatin", saved: "", read: "Example Road" },
		]);
	});

	it("rejects changed ownership and confirmation stamps and drops late permission withdrawals", async () => {
		const a = await capture(),
			b = await capture(),
			c = await capture();
		const personId = await confirm(a);
		await confirm(b);
		const url = await start(a, b, c);
		await ctx.db
			.updateTable("card")
			.set({ confirmed_at: new Date(clock + 1).toISOString() })
			.where("id", "=", a)
			.execute();
		await ctx.db.updateTable("card").set({ person_id: personId }).where("id", "=", b).execute();
		mock().control.enqueue({ value: answer, hold: "late" });
		const done = drain();
		try {
			await held(mock().control, "late");
			await ctx.db
				.updateTable("card")
				.set({ extraction_status: "not_requested" })
				.where("id", "=", c)
				.execute();
		} finally {
			mock().control.release("late");
			await done;
		}
		expect(mock().control.requests).toHaveLength(1);
		expect((await rows()).every((row) => row.reading_json === null)).toBe(true);
		expect((await poll(url)).items).toEqual(
			[a, b, c].map((cardId) => ({ cardId, status: "stale" })),
		);
	});
	it("never pays again after a stored success or failure and handles a lost job", async () => {
		const a = await capture(),
			b = await capture(),
			c = await capture();
		mock().control.enqueue({ status: 401 }, { value: answer });
		const url = await start(a, b);
		await drain();
		await ctx.db
			.updateTable("job")
			.set({ status: "queued", attempts: 0 })
			.where("kind", "=", COMPARE_JOB)
			.execute();
		await drain();
		expect(mock().control.requests).toHaveLength(2);
		expect((await poll(url)).items.map((i) => i.status)).toEqual(["failed", "done"]);
		const lost = await start(c);
		await ctx.db
			.updateTable("job")
			.set({ status: "failed" })
			.where("kind", "=", COMPARE_JOB)
			.where("status", "=", "queued")
			.execute();
		expect((await poll(lost)).items).toMatchObject([{ status: "failed", reason: "internal" }]);
	});
});
