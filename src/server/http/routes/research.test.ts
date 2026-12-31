import { createWriteStream } from "node:fs";
import { join } from "node:path";
import sharp from "sharp";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
	cardContact,
	draft,
	draftIdentity,
	relationship,
} from "../../../../test/helpers/drafts.ts";
import { signedInApp, type TestClient } from "../../../../test/helpers/http.ts";
import { person as personEdit } from "../../../../test/helpers/people.ts";
import { createTestRuntime, type TestRuntime } from "../../../../test/helpers/runtime.ts";
import { MOCK_API_KEY, type MockStep } from "../../../../tools/mock-upstream/server.ts";
import { held, useMockUpstream as mockUpstream } from "../../../../tools/mock-upstream/testkit.ts";
import { aiLimitsSchema, preferencesSchema } from "../../../shared/api.ts";
import { localDate, newId } from "../../../shared/ids.ts";
import {
	researchAcceptedSchema,
	researchListSchema,
	researchQueuedSchema,
	researchSettingSchema,
} from "../../../shared/research.ts";
import type { AiProvider } from "../../../shared/vocab.ts";
import { createApiToken } from "../../auth/tokens.ts";
import { getAiUsage } from "../../domain/ai-usage.ts";
import { restoreInstallationBackup, writeInstallationBackup } from "../../domain/backup.ts";
import { createCardWithDraft } from "../../domain/cards.ts";
import { confirmCard } from "../../domain/confirm.ts";
import { deleteCard, deletePerson } from "../../domain/lifecycle.ts";
import { mergePeople } from "../../domain/merge.ts";
import { savePerson } from "../../domain/people.ts";
import { cardJobHandlers, createCardWork } from "../../domain/pipeline.ts";
import { listResearch, runResearch } from "../../domain/research.ts";
import { readSetting, saveAiSettings, writeSetting } from "../../domain/settings.ts";
import { getJob } from "../../jobs/queue.ts";
import { createJobWorker } from "../../jobs/worker.ts";

const mock = mockUpstream();
let runtime: TestRuntime;
let client: TestClient;
let path: string;
let cardId: string;
let personId: string;
const setting = "/api/settings/research";
const post = { method: "POST" };
const name = { local: "範例晶晶", latin: "Quartz Fiction" };
const organization = { local: "星砂虛構社", latin: "Stardust Fiction" };
const titles = [
	{ local: "編輯", latin: "Editor" },
	{ local: "插畫家", latin: "Illustrator" },
];
const fields = draft(
	name,
	[
		draftIdentity(organization, [...titles, { latin: "PastOnly" }], {
			department: { local: "", latin: "SecretDepartment" },
			contacts: [
				cardContact("phone", "+1 202-555-0101"),
				cardContact("email", "private@example.org"),
				cardContact("address", "42 Secret Road"),
			],
		}),
		draftIdentity({ latin: "OtherCompany" }, [{ latin: "OtherRole" }]),
	],
	{ otherText: ["HiddenPrint"] },
);
const query = { name, organization, titles };
const source = "https://example.org/journal";
const setAi = (provider: AiProvider) =>
	saveAiSettings(runtime.ctx, {
		provider,
		model: "mock-model",
		baseUrl: mock().url,
		apiKey: MOCK_API_KEY,
	});
const enable = (enabled = true, base = !enabled) =>
	client.request(setting, {
		method: "PUT",
		body: JSON.stringify({ enabled, base: { enabled: base } }),
	});
const start = () => client.request(path, post);
const accept = (id: string, findings: number[]) =>
	client.request(`${path}/${id}/accept`, { ...post, body: JSON.stringify({ findings }) });
const rows = () => runtime.ctx.db.selectFrom("card_research").selectAll().execute();
async function listed() {
	const res = await client.request(path);
	expect(res.status).toBe(200);
	const body = await res.json();
	const parsed = researchListSchema.parse(body);
	expect(parsed).toEqual(body);
	return parsed;
}
async function versions() {
	return (await listed()).items;
}
async function person() {
	return runtime.ctx.db
		.selectFrom("person")
		.select(["note", "updated_at", "search_text"])
		.where("id", "=", personId)
		.executeTakeFirstOrThrow();
}
async function denied(res: Response, code: string, reason: string, status = 409) {
	expect(res.status).toBe(status);
	expect(await res.json()).toMatchObject({ error: { code, details: { reason } } });
}
async function drain(all = false) {
	const { ctx } = runtime;
	const worker = all ? createCardWork(ctx) : createJobWorker(ctx, cardJobHandlers(ctx).reading);
	try {
		await worker.idle();
	} finally {
		await worker.stop();
	}
}
async function queue() {
	const response = await start();
	expect(response.status).toBe(202);
	const body = await response.json();
	const queued = researchQueuedSchema.parse(body);
	expect(queued).toEqual(body);
	expect(queued.jobId).toBeTruthy();
	return queued.jobId;
}
async function run(step: MockStep = {}) {
	mock().control.enqueue(step);
	const id = await queue();
	await drain();
	return id;
}
beforeEach(async () => {
	runtime = await createTestRuntime();
	client = await signedInApp(runtime);
	const { ctx } = runtime;
	await setAi("anthropic");
	const front = await sharp({
		create: { width: 300, height: 150, background: "blue", channels: 3 },
	})
		.png()
		.toBuffer();
	cardId = (await createCardWithDraft(ctx, { front, draft: fields })).id;
	path = `/api/cards/${cardId}/research`;
	const result = await confirmCard(
		ctx,
		cardId,
		{
			personId: null,
			draft: fields,
			baseUpdatedAt: null,
			isSelf: false,
			faceIds: [],
			relationship: relationship({ note: "SecretCard" }),
		},
		"owner",
	);
	personId = result.personId;
	await ctx.db
		.updateTable("person")
		.set({ note: "SecretPerson", nickname: "SecretNick" })
		.where("id", "=", personId)
		.execute();
	await ctx.db
		.updateTable("identity")
		.set({ note: "SecretRole" })
		.where("person_id", "=", personId)
		.execute();
	await ctx.db
		.updateTable("identity_title")
		.set({ is_current: 0 })
		.where("title_latin", "=", "PastOnly")
		.execute();
});
afterEach(async () => runtime.dispose());

it.each(["anthropic", "openai"] as const)(
	"sends only the confirmed bilingual query to %s and meters research",
	async (provider) => {
		await setAi(provider);
		await enable();
		await drain(true);
		const { ctx } = runtime;
		const { requests } = mock().control;
		expect(requests).toHaveLength(0);
		const events: unknown[] = [];
		ctx.events.subscribe((event) => events.push(event));
		const job = await run();
		expect(requests).toHaveLength(1);
		const request = requests[0];
		const wire = JSON.stringify(request?.body);
		expect(wire).not.toMatch(
			/555-0101|private@example|Secret|HiddenPrint|PastOnly|OtherCompany|OtherRole/,
		);
		expect(request?.imageCount).toBe(0);
		const body = request?.body as { input: string; messages: { content: string }[] };
		const prompt = body.input ?? body.messages[0]?.content;
		expect(prompt).toMatch(/public.*professional.*one fact.*paragraph.*source.*namesakes/);
		expect(prompt?.split("\n").slice(1)).toEqual([JSON.stringify(query)]);
		expect(await versions()).toMatchObject([
			{
				id: job,
				version: 1,
				status: "done",
				provider,
				model: "mock-model",
				query,
				accepted: null,
				findings: [{ text: "Edits the journal." }, { text: "Founded the journal." }],
			},
		]);
		expect(events).toContainEqual({ type: "card", cardId });
		const record = await getJob(ctx.db, job);
		expect(JSON.stringify(record)).not.toMatch(/Secret|Quartz|mock-key|journal/);
		expect((await person()).note).toBe("SecretPerson");
		const usage = await getAiUsage(ctx);
		expect(usage.byPurpose.find((row) => row.purpose === "research")).toEqual({
			purpose: "research",
			requests: 1,
			calls: 1,
			...request?.usage,
		});
		await runResearch(ctx, record.payload, {
			id: job,
			kind: record.kind,
			signal: new AbortController().signal,
			attempt: 2,
			maxAttempts: 3,
		});
		expect(requests).toHaveLength(1);
	},
);

for (const provider of ["anthropic", "openai"] as const) {
	it.each(["unsupported", "fact"] as const)(
		`${provider} stores %s as incomplete with one usage entry and no partial note`,
		async (kind) => {
			await setAi(provider);
			await enable();
			const before = await person();
			const texts = kind === "fact" ? ["Valid", "x".repeat(1001)] : ["Unsupported"];
			const citation = { url: source, title: "Journal" };
			const result = {
				type: "web_search_tool_result",
				content: [{ type: "web_search_result", url: source }],
			};
			const search = {
				type: "web_search_call",
				status: "completed",
				action: { type: "search", sources: [{ type: "url", url: source }] },
			};
			const blocks = texts.map((text) => ({
				type: "text",
				text,
				citations: [{ type: "web_search_result_location", ...citation }],
			}));
			const content = texts.map((text) => ({
				type: "output_text",
				text: `${text}[1]`,
				annotations: [
					{
						type: "url_citation",
						...citation,
						start_index: text.length,
						end_index: text.length + 3,
					},
				],
			}));
			const message = { type: "message", status: "completed", content };
			const id = await run({
				research: {
					content: kind === "fact" ? [result, ...blocks] : blocks,
					output: kind === "fact" ? [search, message] : [message],
				},
			});
			const [item] = await versions();
			expect(item).toMatchObject({
				id,
				status: "failed",
				reason: "incomplete",
				findings: [],
				accepted: null,
			});
			expect(item?.limit).toBe(kind === "fact" ? "fact" : undefined);
			await denied(await accept(id, [0]), "conflict", "research_not_done");
			expect(await person()).toEqual(before);
			expect((await getAiUsage(runtime.ctx)).byPurpose).toContainEqual({
				purpose: "research",
				requests: 1,
				calls: 1,
				...mock().control.requests[0]?.usage,
			});
		},
	);
}
it("describes past acceptance after note removal and leaves the edit intact", async () => {
	await enable();
	const id = await run();
	expect((await accept(id, [0])).status).toBe(200);
	await runtime.ctx.db
		.updateTable("person")
		.set({ note: "Edited" })
		.where("id", "=", personId)
		.execute();
	const before = await person();
	const repeated = await accept(id, [0]);
	await denied(repeated.clone(), "conflict", "research_accepted");
	expect(await repeated.json()).toMatchObject({
		error: { message: "These findings were added before." },
	});
	expect(await person()).toEqual(before);
	expect((await versions())[0]?.accepted).toEqual([0]);
});

it("defaults off, requires a base, blocks stale saves, unsupported providers and unconfirmed cards", async () => {
	const initial = await (await client.request(setting)).json();
	expect(researchSettingSchema.parse(initial)).toEqual(initial);
	expect(initial).toEqual({ enabled: false });
	await denied(await start(), "not_configured", "research_off");
	expect((await client.request(setting, { method: "PUT", body: '{"enabled":true}' })).status).toBe(
		400,
	);
	const events: unknown[] = [];
	runtime.ctx.events.subscribe((event) => events.push(event));
	const saved = await (await enable()).json();
	expect(events).toContainEqual({ type: "system" });
	expect(researchSettingSchema.parse(saved)).toEqual(saved);
	expect(saved).toEqual({ enabled: true });
	await denied(await enable(false, false), "conflict", "research_changed");
	for (const provider of ["gemini", "openai-compatible"] as const) {
		await setAi(provider);
		await denied(await start(), "not_configured", "research_unsupported");
	}
	await setAi("openai");
	const { db } = runtime.ctx;
	await db.updateTable("card").set({ status: "archived" }).where("id", "=", cardId).execute();
	await denied(await start(), "conflict", "research_needs_confirmed_card");
	await db
		.updateTable("card")
		.set({ status: "confirmed", person_id: null })
		.where("id", "=", cardId)
		.execute();
	await denied(await start(), "conflict", "research_needs_confirmed_card");
	await drain();
	expect(mock().control.requests).toHaveLength(0);
	expect(await rows()).toEqual([]);
});

it("checks owner sessions, read-only tokens, cross-site requests and entity IDs", async () => {
	const { ctx } = runtime;
	await enable();
	const id = await run();
	const acceptPath = `${path}/${id}/accept`;
	for (const scope of ["read", "write"] as const) {
		const { token } = await createApiToken(ctx.db, ctx.now().toISOString(), { scope, name: scope });
		const headers = { authorization: `Bearer ${token}` };
		expect((await client.anonymous(path, { headers })).status).toBe(200);
		for (const [url, method] of [
			[path, "POST"],
			[acceptPath, "POST"],
			[setting, "PUT"],
			[setting, "GET"],
		] as const) {
			await denied(
				await client.anonymous(url, { method, headers }),
				"forbidden",
				scope === "read" && method !== "GET" ? "read_only_token" : "session_required",
				403,
			);
		}
	}
	for (const [url, method] of [
		[path, "GET"],
		[path, "POST"],
		[acceptPath, "POST"],
		[setting, "GET"],
		[setting, "PUT"],
	] as const) {
		await denied(
			await client.request(url, { method, headers: { "sec-fetch-site": "cross-site" } }),
			"forbidden",
			"cross_site",
			403,
		);
	}
	expect((await client.anonymous(path)).status).toBe(401);
	expect((await client.request(path.replace(cardId, `${cardId}%00`))).status).toBe(404);
	expect((await accept(`${id}%00`, [0])).status).toBe(404);
	expect((await accept(newId(), [0])).status).toBe(404);
	expect(mock().control.requests).toHaveLength(1);
});

it("serializes queued and running work, keeps every version, and rechecks consent and destination", async () => {
	await enable();
	const { control } = mock();
	control.enqueue({ hold: "working" });
	const id = await queue();
	expect((await listed()).running).toBe(true);
	await denied(await start(), "conflict", "research_running");
	const work = drain();
	try {
		await held(control, "working");
		expect((await listed()).running).toBe(true);
		await denied(await start(), "conflict", "research_running");
	} finally {
		control.release("working");
		await work;
	}
	expect((await listed()).running).toBeUndefined();
	const [original] = await versions();
	expect(original?.id).toBe(id);
	const empty = await run({ body: "empty" });
	const failed = await run({ research: { pauseTurn: true } });
	await run({ status: 401 });
	await queue();
	await setAi("openai");
	await drain();
	await queue();
	await enable(false);
	await drain();
	await denied(await start(), "not_configured", "research_off");
	const items = await versions();
	expect(items).toMatchObject([
		{ version: 6, status: "failed", reason: "research_off", query: null },
		{ version: 5, status: "failed", reason: "research_changed", query: null },
		{ version: 4, status: "failed", reason: "auth", query },
		{ version: 3, status: "failed", reason: "incomplete", findings: [] },
		{ version: 2, status: "empty", findings: [], reason: null },
		{ version: 1, status: "done" },
	]);
	expect(items.at(-1)).toEqual(original);
	expect(control.requests).toHaveLength(4);
	expect((await getAiUsage(runtime.ctx)).totals.calls).toBe(4);
	for (const bad of [failed, empty])
		await denied(await accept(bad, [0]), "conflict", "research_not_done");
	expect((await person()).note).toBe("SecretPerson");
	expect((await accept(id, [0])).status).toBe(200);
});

it("appends only new selected indexes once, atomically, in the saved language with dated sources", async () => {
	const { ctx } = runtime;
	await enable();
	const id = await run();
	const before = await person();
	for (const invalid of [[], [-1], [0, 2], [0.5], Array(13).fill(0)])
		expect((await accept(id, invalid)).status).toBe(400);
	expect(await person()).toEqual(before);
	const responses = await Promise.all([accept(id, Array(12).fill(1)), accept(id, [1])]);
	expect(responses.map((r) => r.status).sort()).toEqual([200, 409]);
	await denied(await accept(id, [1]), "conflict", "research_accepted");
	const date = localDate(ctx.config.timeZone, ctx.now());
	const first = `SecretPerson\n\n${date} 背景資料（AI 整理，已附來源）\nFounded the journal.\n${source}`;
	expect((await person()).note).toBe(first);
	expect((await person()).updated_at > before.updated_at).toBe(true);
	expect((await person()).search_text).toContain("journal");
	await writeSetting(
		ctx.db,
		ctx.now().toISOString(),
		"preferences",
		preferencesSchema.parse({ language: "en" }),
	);
	const result = await (await accept(id, [1, 0])).json();
	expect(researchAcceptedSchema.parse(result)).toEqual(result);
	expect(result).toEqual({ personId, accepted: [1, 0] });
	expect((await person()).note).toBe(
		`${first}\n\n${date} Background (gathered by AI, sources attached)\nEdits the journal.\n${source}`,
	);
	expect((await versions())[0]?.accepted).toEqual([1, 0]);
});
it("refuses a note over 20000 characters without marking a finding accepted", async () => {
	await enable();
	const id = await run();
	const { ctx } = runtime;
	const added = `\n\n2026-12-30 背景資料（AI 整理，已附來源）\nEdits the journal.\n${source}`
		.length;
	const fill = (size: number) =>
		ctx.db
			.updateTable("person")
			.set({ note: "x".repeat(size - added) })
			.where("id", "=", personId)
			.execute();
	await fill(20001);
	await denied(await accept(id, [0]), "bad_request", "research_note_full", 400);
	expect((await versions())[0]?.accepted).toBeNull();
	expect((await person()).note).toHaveLength(20001 - added);
	await fill(20000);
	expect((await accept(id, [0])).status).toBe(200);
	expect((await person()).note).toHaveLength(20000);
});
it("applies both monthly limits before enqueue and at dispatch", async () => {
	await enable();
	const { ctx } = runtime;
	const limits = (monthlyCalls: number | null, monthlyTokens: number | null) =>
		writeSetting(
			ctx.db,
			ctx.now().toISOString(),
			"aiLimits",
			aiLimitsSchema.parse({ monthlyCalls, monthlyTokens }),
		);
	await run();
	await limits(1, null);
	expect((await start()).status).toBe(429);
	await limits(null, 1);
	expect(await (await start()).json()).toMatchObject({
		error: { code: "quota_exceeded", details: { which: "tokens" } },
	});
	await limits(null, null);
	await queue();
	await limits(1, null);
	await drain();
	expect((await versions())[0]).toMatchObject({
		status: "failed",
		reason: "quota_exceeded",
		query: null,
	});
	expect(mock().control.requests).toHaveLength(1);
});

it("round-trips all versions, accepted indexes, usage and consent through native backup", async () => {
	await enable();
	const id = await run();
	await accept(id, [0]);
	await run({ body: "empty" });
	const target = await createTestRuntime();
	try {
		const file = join(runtime.dataDir, "research.zip");
		await writeInstallationBackup(runtime.ctx, createWriteStream(file));
		const report = await restoreInstallationBackup(target.ctx, file);
		expect(report.rows.card_research).toBe(2);
		expect(await listResearch(target.ctx.db, cardId)).toEqual({ items: await versions() });
		expect(await readSetting(target.ctx.db, "research")).toEqual({ enabled: true });
		expect((await getAiUsage(target.ctx)).totals.calls).toBe(2);
	} finally {
		await target.dispose();
	}
});

it("removes versions on card deletion", async () => {
	await enable();
	await run();
	expect(await rows()).toHaveLength(1);
	await deleteCard(runtime.ctx, cardId, "owner");
	expect(await rows()).toEqual([]);
});
it("erases queued research with the contact without sending it", async () => {
	const { ctx } = runtime;
	await enable();
	const job = await queue();
	expect((await getJob(ctx.db, job)).payload).toMatchObject({ personId });
	await deletePerson(ctx, personId, { deleteCards: true }, "owner");
	expect(JSON.stringify(await ctx.db.selectFrom("job").selectAll().execute())).not.toContain(
		personId,
	);
	await drain();
	expect(mock().control.requests).toHaveLength(0);
});

it("keeps unrelated research even if its model name contains the erased ID", async () => {
	const { ctx } = runtime;
	const other = await savePerson(
		ctx,
		null,
		{
			baseUpdatedAt: null,
			edit: personEdit({ latin: "Fern Fiction" }),
		},
		"owner",
	);
	await saveAiSettings(ctx, {
		provider: "anthropic",
		model: `model-${other.id}`,
		baseUrl: mock().url,
		apiKey: MOCK_API_KEY,
	});
	await enable();
	const id = await queue();
	const before = await getJob(ctx.db, id);
	expect(before.payload).toMatchObject({ personId, model: `model-${other.id}` });
	await deletePerson(ctx, other.id, { deleteCards: false }, "owner");
	await expect(getJob(ctx.db, id)).resolves.toEqual(before);
	await drain();
	expect(await versions()).toMatchObject([{ id, status: "done" }]);
});

it("erases versions and research jobs even when keeping cards and ignores a late answer", async () => {
	await enable();
	const completed = await run();
	const { control } = mock();
	expect(await rows()).toHaveLength(1);
	control.enqueue({ hold: "erase" });
	const running = await queue();
	const { db } = runtime.ctx;
	const jobs = () =>
		db.selectFrom("job").selectAll().where("id", "in", [completed, running]).execute();
	const work = drain();
	try {
		await held(control, "erase");
		expect((await jobs()).map((job) => JSON.parse(job.payload_json).personId)).toEqual([
			personId,
			personId,
		]);
		await deletePerson(runtime.ctx, personId, { deleteCards: false }, "owner");
		expect(JSON.stringify(await jobs())).not.toContain(personId);
		expect(await jobs()).toEqual([
			expect.objectContaining({
				id: running,
				status: "done",
				locked_by: null,
				locked_until: null,
				dedupe_key: null,
				finished_at: expect.any(String),
			}),
		]);
		expect(await listed()).toEqual({ items: [] });
	} finally {
		control.release("erase");
		await work;
	}
	expect(await getJob(db, running)).toMatchObject({
		status: "done",
		result: "cancelled",
		payload: null,
	});
	expect(await rows()).toEqual([]);
	expect(await versions()).toEqual([]);
});

it("allows 50 current titles, rejects overflow and never sends a changed query", async () => {
	await enable();
	const { db } = runtime.ctx;
	const title = await db
		.selectFrom("identity_title")
		.selectAll()
		.where("title_latin", "=", "Editor")
		.executeTakeFirstOrThrow();
	const extra = (i: number) => ({
		...title,
		id: newId(),
		sort_order: i,
		title_latin: `Title ${i}`,
	});
	await db
		.insertInto("identity_title")
		.values(Array.from({ length: 48 }, (_, i) => extra(i + 3)))
		.execute();
	await run();
	expect((await versions())[0]?.query?.titles).toHaveLength(50);
	await queue();
	await db
		.updateTable("person")
		.set({ name_latin: "Another Fiction" })
		.where("id", "=", personId)
		.execute();
	await drain();
	expect((await versions())[0]?.reason).toBe("research_changed");
	await db.insertInto("identity_title").values(extra(51)).execute();
	expect((await start()).status).toBe(400);
	expect(mock().control.requests).toHaveLength(1);
});

it("binds acceptance to the version, card and original person and clears reassigned research on erasure", async () => {
	await enable();
	const id = await run();
	const { ctx } = runtime;
	const card = await ctx.db
		.selectFrom("card")
		.selectAll()
		.where("id", "=", cardId)
		.executeTakeFirstOrThrow();
	const original = await ctx.db
		.selectFrom("person")
		.selectAll()
		.where("id", "=", personId)
		.executeTakeFirstOrThrow();
	const other = newId();
	await ctx.db
		.insertInto("person")
		.values({ ...original, id: other })
		.execute();
	const second = newId();
	await ctx.db
		.insertInto("card")
		.values({ ...card, id: second })
		.execute();
	const firstPath = path;
	path = `/api/cards/${second}/research`;
	expect((await accept(id, [0])).status).toBe(404);
	await run();
	expect((await versions()).map((v) => v.version)).toEqual([1]);
	path = firstPath;
	expect((await versions())[0]?.sameContact).toBe(true);
	for (const state of [
		{ status: "archived", person_id: personId },
		{ status: "draft", person_id: null },
		{ status: "confirmed", person_id: null },
	] as const) {
		await ctx.db.updateTable("card").set(state).where("id", "=", cardId).execute();
		expect((await versions())[0]?.sameContact).toBe(false);
		await denied(await accept(id, [0]), "conflict", "research_changed");
	}
	await ctx.db
		.updateTable("card")
		.set({ status: "confirmed", person_id: other })
		.where("id", "=", cardId)
		.execute();
	expect((await versions())[0]?.sameContact).toBe(false);
	await denied(await accept(id, [0]), "conflict", "research_changed");
	await deletePerson(ctx, other, { deleteCards: false }, "owner");
	expect(await versions()).toEqual([]);
	expect(await rows()).toHaveLength(1);
	await ctx.db
		.updateTable("card")
		.set({ person_id: null, status: "draft" })
		.where("id", "=", second)
		.execute();
	await deletePerson(ctx, personId, { deleteCards: false }, "owner");
	expect(await rows()).toEqual([]);
});

it("accepts findings about a contact that was merged into the card's contact", async () => {
	const { ctx } = runtime;
	await enable();
	const id = await run();
	const front = await sharp({
		create: { width: 300, height: 150, background: "red", channels: 3 },
	})
		.png()
		.toBuffer();
	const keptDraft = draft({ local: "範例月月", latin: "Moon Fiction" }, [
		draftIdentity({ latin: "Moon Studio" }, [{ latin: "Painter" }]),
	]);
	const keptCard = (await createCardWithDraft(ctx, { front, draft: keptDraft })).id;
	const kept = await confirmCard(
		ctx,
		keptCard,
		{
			personId: null,
			draft: keptDraft,
			baseUpdatedAt: null,
			isSelf: false,
			faceIds: [],
			relationship: relationship(),
		},
		"owner",
	);
	await mergePeople(ctx, kept.personId, personId, "owner");
	expect((await versions())[0]?.sameContact).toBe(true);
	expect(await (await accept(id, [0])).json()).toEqual({ personId: kept.personId, accepted: [0] });
	const { note } = await ctx.db
		.selectFrom("person")
		.select("note")
		.where("id", "=", kept.personId)
		.executeTakeFirstOrThrow();
	expect(note).toContain(`背景資料（AI 整理，已附來源）\nEdits the journal.\n${source}`);
});

it("requires an AI configuration and sends no other role when the card has none", async () => {
	const { ctx } = runtime;
	await enable();
	await saveAiSettings(ctx, { provider: null, baseUrl: null, apiKey: "", model: "" });
	expect(await (await start()).json()).toMatchObject({ error: { code: "not_configured" } });
	await setAi("openai");
	await ctx.db.deleteFrom("card_identity").where("card_id", "=", cardId).execute();
	await run();
	expect((await versions())[0]?.query).toEqual({
		name,
		organization: { local: "", latin: "" },
		titles: [],
	});
	expect(mock().control.requests).toHaveLength(1);
});

it("discards an in-flight result after reconfirmation or reassignment", async () => {
	const { ctx } = runtime;
	const { control } = mock();
	await enable();
	const person = await ctx.db
		.selectFrom("person")
		.selectAll()
		.where("id", "=", personId)
		.executeTakeFirstOrThrow();
	const other = newId();
	await ctx.db
		.insertInto("person")
		.values({ ...person, id: other })
		.execute();
	for (const change of [{ confirmed_at: "2025-01-01T00:00:00.000Z" }, { person_id: other }]) {
		control.enqueue({ hold: "relink" });
		await queue();
		const work = drain();
		try {
			await held(control, "relink");
			await ctx.db.updateTable("card").set(change).where("id", "=", cardId).execute();
		} finally {
			control.release("relink");
			await work;
		}
		expect(await rows()).toEqual([]);
	}
});

it("accepts twelve findings in one block with all source URLs and rejects index twelve", async () => {
	await enable();
	const urls = [source, "https://example.org/second"];
	const indexes = Array.from({ length: 12 }, (_, i) => i);
	const content = [
		{
			type: "web_search_tool_result",
			content: urls.map((url) => ({ url, type: "web_search_result" })),
		},
		...indexes.map((i) => ({
			type: "text",
			text: `Fact ${i}`,
			citations: urls.map((url) => ({ url, title: "Source", type: "web_search_result_location" })),
		})),
	];
	const id = await run({ research: { content } });
	expect((await accept(id, [12])).status).toBe(400);
	expect((await accept(id, indexes)).status).toBe(200);
	const lines = (await person()).note.split("\n");
	expect(lines.slice(3)).toEqual(indexes.flatMap((i) => [`Fact ${i}`, ...urls]));
	expect((await versions())[0]?.accepted).toEqual(indexes);
});
