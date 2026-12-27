import { afterEach, expect, it, vi } from "vitest";
import {
	type AiSettingsView,
	aiBaseSchema,
	cardSvgQuerySchema,
	type Settings,
	sameSettingField,
	scanSheetQuerySchema,
} from "../../../shared/api.ts";
import { bilingual } from "../../../shared/bilingual.ts";
import {
	admin,
	applyImport,
	backupUrl,
	cardPreview,
	digitalUrl,
	exportUrl,
	type Inspection,
	inspectBackup,
	previewImport,
	restoreBackup,
	scanUrl,
} from "../../data/admin.ts";
import { ApiError } from "../../data/client.ts";
import { timestamp, translate } from "../../i18n/index.tsx";
import {
	aiBase,
	aiDraft,
	aiEdit,
	aiForm,
	bytes,
	changeProvider,
	decision,
	deviceLabel,
	editLimit,
	editSettings,
	filterModels,
	type Incoming,
	limitConflict,
	mcpConfig,
	modelSuggestions,
	occupied,
	pictureStatus,
	readFilter,
	reconcileLimits,
	reconcileSettings,
	roleName,
	settingConflict,
	uploadError,
} from "./logic.ts";

afterEach(() => vi.unstubAllGlobals());

it("refreshes untouched limits and compares each draft with the value at its first edit", () => {
	const initial = { monthlyCalls: null, monthlyTokens: null, warningPercent: 80 };
	const calls = editLimit({}, initial, "monthlyCalls", "123");
	const tokens = { ...initial, monthlyTokens: 456 };
	expect(reconcileLimits(tokens, calls)).toEqual({
		form: { monthlyCalls: "123", monthlyTokens: "456", warningPercent: "80" },
		input: { ...tokens, monthlyCalls: 123, base: tokens },
		changed: {},
	});
	const draft = editLimit(calls, tokens, "monthlyTokens", "");
	const remote = { monthlyCalls: 0, monthlyTokens: 999, warningPercent: 90 };
	const continued = editLimit(draft, remote, "monthlyCalls", "1234");
	expect(reconcileLimits(remote, continued)).toEqual({
		form: { monthlyCalls: "1234", monthlyTokens: "", warningPercent: "90" },
		input: { ...remote, monthlyCalls: 1234, monthlyTokens: null, base: remote },
		changed: { monthlyCalls: "0", monthlyTokens: "999" },
	});
	expect(reconcileLimits(initial, continued).changed).toEqual({});
});

it("rebases only edited limits after a refusal and shows the newly saved pause", () => {
	const original = { monthlyCalls: null, monthlyTokens: 100, warningPercent: 80 };
	const warning = editLimit({}, original, "warningPercent", "090");
	const draft = editLimit(warning, original, "monthlyTokens", "");
	const stored = { ...original, monthlyCalls: 0, monthlyTokens: 200 };
	const retry = reconcileLimits(stored, draft, original);
	expect(retry.form).toEqual({ monthlyCalls: "0", monthlyTokens: "", warningPercent: "090" });
	expect(retry.changed).toEqual({ monthlyCalls: "0", monthlyTokens: "200", warningPercent: "80" });
	expect(retry.input).toEqual({
		monthlyCalls: 0,
		monthlyTokens: null,
		warningPercent: 90,
		base: stored,
	});
	expect(reconcileLimits(stored, {}).input).toEqual({ ...stored, base: stored });
});

it("accepts only a complete limits_changed conflict as a new base", () => {
	const stored = { monthlyCalls: 0, monthlyTokens: null, warningPercent: 80 };
	const details = { reason: "limits_changed", stored };
	expect(limitConflict(new ApiError("conflict", "", 409, details))).toEqual(stored);
	expect(
		limitConflict(new ApiError("conflict", "", 409, { ...details, stored: {} })),
	).toBeUndefined();
	expect(limitConflict(new ApiError("conflict", "", 409, { stored }))).toBeUndefined();
	expect(limitConflict(new ApiError("network", "", 0, details))).toBeUndefined();
});

it("shows a limit cleared elsewhere and follows live changes again after reverting", () => {
	const initial = { monthlyCalls: 10, monthlyTokens: null, warningPercent: 80 };
	const draft = editLimit({}, initial, "monthlyCalls", "0");
	const remote = { ...initial, monthlyCalls: null };
	expect(reconcileLimits(remote, draft).changed).toEqual({ monthlyCalls: "" });
	const reverted = editLimit(draft, remote, "monthlyCalls", "");
	expect(reconcileLimits(initial, reverted).form.monthlyCalls).toBe("10");
});

const ai: AiSettingsView = {
	provider: "openai-compatible",
	model: "model",
	baseUrl: "http://127.0.0.1:8080",
	hasApiKey: true,
	fromEnvironment: false,
};

it("refreshes untouched preferences and shows both saved values on refusal", () => {
	const original = { language: "zh-TW", defaultRegion: "TW" };
	const draft = editSettings({}, original, { defaultRegion: "U" });
	const live = { ...original, language: "en" };
	expect(reconcileSettings(live, draft)).toEqual({
		value: { ...live, defaultRegion: "U" },
		changed: new Set(),
	});
	const saved = { ...live, defaultRegion: "JP" };
	expect(reconcileSettings(saved, draft).changed).toEqual(new Set(["defaultRegion"]));
	expect(reconcileSettings(saved, draft, original).changed).toEqual(
		new Set(["language", "defaultRegion"]),
	);
	expect(editSettings(draft, saved, { defaultRegion: "JP" })).toEqual({});
});

it("compares tag selections as sets and distinguishes empty from everyone", () => {
	expect(sameSettingField(["a", "b"], ["b", "a"])).toBe(true);
	expect(sameSettingField(["a", "a"], ["a", "b"])).toBe(false);
	expect(sameSettingField(["a", "b"], ["a", "a"])).toBe(false);
	expect(sameSettingField(["a", "a"], ["a"])).toBe(true);
	expect(sameSettingField([], null)).toBe(false);
});

it("drops the tag draft when a rechecked tag restores the saved selection", () => {
	const stored = { tagIds: ["a", "b"] };
	const draft = editSettings({}, stored, { tagIds: ["b"] });
	expect(editSettings(draft, stored, { tagIds: ["b", "a"] })).toEqual({});
});

it("keeps daily edits apart from everyone and compares tag IDs by value", () => {
	const initial: { tagIds: string[] | null; daily: boolean } = { tagIds: null, daily: false };
	const draft = editSettings({}, initial, { daily: true });
	const stored = { tagIds: ["a", "b"], daily: false };
	expect(reconcileSettings(stored, draft, initial).value).toEqual({ ...stored, daily: true });
	const everyone = editSettings(draft, stored, { tagIds: null });
	expect(reconcileSettings({ ...stored, tagIds: ["a", "b"] }, everyone).changed.size).toBe(0);
	expect(reconcileSettings({ ...stored, tagIds: ["b"] }, everyone).value.tagIds).toBeNull();
	expect(editSettings(everyone, stored, { tagIds: ["a", "b"] })).toEqual(draft);
});

it("preserves typed threshold text and both values of a refused suggestion", () => {
	const fields = { suggestThreshold: "0.35", strongThreshold: "0.5" };
	const saved = { ...fields, strongThreshold: "0.6" };
	const manual = editSettings({}, fields, { suggestThreshold: "0.40" });
	expect(reconcileSettings(saved, manual, fields).value).toEqual({
		...saved,
		suggestThreshold: "0.40",
	});
	const pair = { suggestThreshold: "0.4", strongThreshold: "0.5" };
	const suggestion = editSettings({}, fields, pair, ["suggestThreshold", "strongThreshold"]);
	expect(reconcileSettings(saved, suggestion, fields).value).toEqual(pair);
});

it("rebases a model edit on the saved endpoint and excludes key fields from AI snapshots", () => {
	const base = aiBase(ai);
	expect(base).toEqual({ provider: ai.provider, model: ai.model, baseUrl: ai.baseUrl });
	const next = { ...base, baseUrl: "https://example.org" };
	const conflict = (stored: unknown) =>
		settingConflict(
			new ApiError("conflict", "", 409, { reason: "ai_changed", stored }),
			"ai_changed",
			aiBaseSchema,
		);
	expect(conflict(next)).toEqual(next);
	expect(conflict({ ...next, apiKey: "secret" })).toBeUndefined();
	const initial = aiDraft(ai);
	const draft = editSettings({}, initial, { model: "mine" });
	const updated = { ...ai, ...next };
	const { value } = reconcileSettings(aiDraft(updated), draft, initial);
	expect(aiForm(updated, value).input).toEqual({ ...next, model: "mine", apiKey: null });
});

it.each([
	["URL", { baseUrl: "https://example.org" }],
	["provider", { provider: "gemini" }],
] as const)("pins the connection for a %s change alone", (_, patch) => {
	expect(aiEdit(ai, aiDraft(ai), patch).pin).toEqual(["provider", "baseUrl", "serverProvider"]);
});

it("keeps an edited URL with its provider across a live provider change", () => {
	const fields = aiDraft(ai);
	const baseUrl = "https://example.org";
	const edit = aiEdit(ai, fields, { baseUrl });
	const draft = editSettings({}, fields, edit.patch, edit.pin);
	const live = aiDraft({ ...ai, provider: "gemini", baseUrl: null });
	const { value } = reconcileSettings(live, draft);
	expect(value).toMatchObject({ provider: ai.provider, serverProvider: ai.provider, baseUrl });
});

it("keeps a typed key at the original server when a new address arrives", () => {
	const hosted = { ...ai, provider: "openai" as const };
	const fields = aiDraft(hosted);
	const edit = aiEdit(hosted, fields, { key: "typed" });
	const draft = editSettings({}, fields, edit.patch, edit.pin);
	const next = {
		...ai,
		baseUrl: "https://example.org",
		model: "updated",
		provider: "gemini" as const,
	};
	const { value, changed } = reconcileSettings(aiDraft(next), draft, fields);
	expect(changed.has("baseUrl")).toBe(true);
	expect(aiForm(next, value).input).toEqual({
		...aiBase(hosted),
		model: "updated",
		apiKey: "typed",
	});
});

const models: Settings["aiModels"] = {
	gemini: {
		default: "first",
		suggested: [
			{ id: "first", note: { zh: "預設", en: "Default" } },
			{ id: "second", note: { zh: "輕量", en: "Lightweight" } },
		],
	},
	anthropic: { default: "opus", suggested: [] },
	openai: { default: "sol", suggested: [] },
	"openai-compatible": { default: null, suggested: [] },
};

it("clears the typed flag for the saved model only under its saved provider", () => {
	const fields = aiDraft(ai);
	const typed = { model: ai.model, modelTyped: true };
	const away = changeProvider(fields, "gemini", models, ai);
	expect(aiEdit(ai, away, typed).patch.modelTyped).toBe(true);
	expect(aiEdit(ai, fields, typed).patch.modelTyped).toBe(false);
});

it("uses the next provider's default after typing the saved model back", () => {
	const edited = { ...aiDraft(ai), model: "custom", modelTyped: true };
	const { patch } = aiEdit(ai, edited, { model: ai.model, modelTyped: true });
	const next = changeProvider({ ...edited, ...patch }, "gemini", models, ai);
	expect(next.model).toBe(models.gemini.default);
});

it("prefills each provider's default and keeps only an id the owner typed", () => {
	const none = { ...ai, provider: null, model: "", baseUrl: null, hasApiKey: false };
	const first = changeProvider(aiDraft(none), "gemini", models, none);
	expect(first.model).toBe("first");
	expect(changeProvider(first, "openai", models, none).model).toBe("sol");
	expect(changeProvider(first, "openai-compatible", models, none).model).toBe("");
	// A suggestion chosen from a provider's list means nothing to the next provider.
	expect(changeProvider({ ...first, model: "second" }, "anthropic", models, none).model).toBe(
		"opus",
	);
	expect(changeProvider({ ...first, modelTyped: true }, "openai", models, none).model).toBe(
		"first",
	);
	expect(
		changeProvider({ ...first, modelTyped: true, model: " " }, "anthropic", models, none).model,
	).toBe("opus");
	const typed = { ...first, model: "custom", modelTyped: true, key: "one-time" };
	const off = changeProvider(typed, null, models, none);
	expect(changeProvider(off, "openai", models, none)).toMatchObject({
		model: "custom",
		key: "",
		baseUrl: "",
	});
});

it("brings back the saved model and address, and so the saved key, with the saved provider", () => {
	const away = changeProvider(aiDraft(ai), "gemini", models, ai);
	expect(away).toMatchObject({ model: "first", baseUrl: "" });
	expect(aiForm(ai, away).input.apiKey).toBe("");
	const back = changeProvider(away, "openai-compatible", models, ai);
	expect(back).toMatchObject({ model: "model", baseUrl: "http://127.0.0.1:8080", key: "" });
	expect(aiForm(ai, back).input.apiKey).toBeNull();
});

it("keeps the suggestion order and selects notes in the UI language", () => {
	expect(modelSuggestions(models.gemini, "zh-TW")).toEqual([
		{ id: "first", note: "預設" },
		{ id: "second", note: "輕量" },
	]);
	expect(modelSuggestions(models.gemini, "en")).toEqual([
		{ id: "first", note: "Default" },
		{ id: "second", note: "Lightweight" },
	]);
	expect(modelSuggestions(models["openai-compatible"], "en")).toEqual([]);
});

it("filters provider ids by case-insensitive substring without changing their spelling", () => {
	const ids = ["First", "small-V1", "small-v2"];
	expect(filterModels(ids, "  ")).toEqual(ids);
	expect(filterModels(ids, " SMALL-v ")).toEqual(ids.slice(1));
	expect(filterModels(ids, "absent")).toEqual([]);
});

it("lists before choosing a model, sends only connection fields and validates both directions", async () => {
	const result = { provider: ai.provider, models: ["a", "b"] };
	const send = vi
		.fn<typeof fetch>()
		.mockResolvedValueOnce(Response.json({ ...result, apiKey: "excluded" }))
		.mockResolvedValueOnce(Response.json({ ...result, models: [1] }));
	vi.stubGlobal("fetch", send);
	const draft = { ...aiDraft(ai), model: "", key: " new-key " };
	const { input } = aiForm(ai, draft);
	expect(await admin.listAiModels(input)).toEqual(result);
	expect(send).toHaveBeenCalledWith(
		"/api/settings/ai/models",
		expect.objectContaining({
			method: "POST",
			body: JSON.stringify({ baseUrl: ai.baseUrl, apiKey: "new-key", provider: ai.provider }),
		}),
	);
	expect(() => admin.listAiModels({ ...input, baseUrl: "file:///invalid" })).toThrow();
	await expect(admin.listAiModels(aiForm(ai, aiDraft(ai)).input)).rejects.toThrow();
	expect(send).toHaveBeenCalledTimes(2);
});

it("retains a saved hosted provider's server override and key", () => {
	const hosted = { ...ai, provider: "gemini" } as const;
	expect(aiForm(hosted, aiDraft(hosted)).input).toMatchObject({
		baseUrl: ai.baseUrl,
		apiKey: null,
	});
});
it("retains a key only at the same endpoint and marks destructive changes", () => {
	const form = aiDraft(ai);
	expect(form.key).toBe("");
	expect(aiForm(ai, { ...form, baseUrl: `${ai.baseUrl}/` })).toMatchObject({
		input: { apiKey: null },
		replace: false,
		valid: true,
	});
	expect(aiForm(ai, { ...form, baseUrl: "https://example.test" })).toMatchObject({
		input: { apiKey: "" },
		replace: true,
	});
	expect(aiForm(ai, { ...form, provider: "gemini" })).toMatchObject({
		valid: false,
		missingKey: true,
	});
	expect(aiForm(ai, { ...form, provider: "openai", key: " test " })).toMatchObject({
		input: { apiKey: "test", baseUrl: null },
		valid: true,
	});
	expect(aiForm(ai, { ...form, clear: true }).input.apiKey).toBe("");
	expect(aiForm(ai, { ...form, provider: null }).input).toEqual({
		provider: null,
		apiKey: "",
		baseUrl: null,
		model: "",
	});
	expect(aiForm(ai, { ...form, baseUrl: "file:///bad" }).valid).toBe(false);
	expect(aiForm(ai, { ...form, model: " " }).valid).toBe(false);
});
it("formats server sizes and timestamps and produces valid HTTP client JSON", () => {
	expect([null, 0, 1024, 1572864, 2 ** 40].map(bytes)).toEqual([
		"—",
		"0 B",
		"1 KiB",
		"1.5 MiB",
		"1 TiB",
	]);
	expect(timestamp("2026-01-01T23:30:00Z", "en", "UTC")).toBe("Jan 1, 2026 23:30 UTC");
	expect(timestamp("2026-01-01T23:30:00Z", "zh-TW", "Asia/Taipei")).toBe(
		"2026年1月2日 07:30 Asia/Taipei",
	);
	expect(
		JSON.parse(mcpConfig("https://example.test:8443", "token")).mcpServers["my-network"],
	).toEqual({
		type: "http",
		url: "https://example.test:8443/api/mcp",
		headers: { Authorization: "Bearer token" },
	});
});
it("preserves filters, groups, ids and archive state independent of pagination", () => {
	const selection = readFilter(
		"q=abc&any=one%7Ctwo,three&tagIds=a,b&limit=5&cursor=10&status=archived",
	);
	if (!selection.success) throw selection.error;
	const link = new URL(exportUrl("v4", selection.data, true), "http://localhost");
	expect(Object.fromEntries(link.searchParams)).toEqual({
		version: "4.0",
		photos: "1",
		q: "abc",
		any: "one|two,three",
		tagIds: "a,b",
		status: "archived",
	});
	expect(readFilter("status=missing").success).toBe(false);
	expect(exportUrl("v3", { ids: ["a", "b"] }, false)).toBe(
		"/api/export/contacts.vcf?ids=a%2Cb&version=3.0&photos=0",
	);
	expect(exportUrl("csv", {}, true)).toBe("/api/export/contacts.csv");
	expect(exportUrl("google", {}, false)).toBe("/api/export/google.csv");
	expect(exportUrl("json", {}, false)).toBe("/api/export/contacts.json");
	expect(backupUrl(false)).toBe("/api/backup?photos=0");
});
it("keeps preview options in the digital print URL and enforces scan limits", () => {
	const scan = scanSheetQuerySchema.parse({ cards: ["a", "b"], backs: "duplex", copies: 20 });
	expect(scanUrl(scan)).toBe(
		"/api/print/scan-sheet.pdf?cards=a%2Cb&paper=A4&size=90x54&backs=duplex&cropMarks=1&copies=20",
	);
	expect(() => scanUrl({ ...scan, copies: 21 })).toThrow();
	expect(() => scanUrl({ ...scan, cards: Array(201).fill("a") })).toThrow();
	const card = cardSvgQuerySchema.parse({ template: "minimal", script: "latin", photo: "1" });
	const preview = digitalUrl("a", "b", card);
	expect(() => digitalUrl("a", "b", card, { paper: "Letter", cropMarks: "0", count: 0 })).toThrow();
	expect(preview).toContain(
		"/api/people/a/identities/b/card.svg?template=minimal&script=latin&size=90x54&accent=%231e3a8a&photo=1",
	);
	expect(digitalUrl("a", "b", card, { paper: "Letter", cropMarks: "0", count: 4 })).toBe(
		`${preview.replace("card.svg", "card-sheet.pdf")}&paper=Letter&cropMarks=0&count=4`,
	);
});
it("joins the current titles of a bilingual role without displaying retired titles", () => {
	expect(
		roleName({
			id: "id",
			organization: null,
			department: bilingual("甲", "A"),
			titles: [
				{ id: "t", title: bilingual("乙"), isCurrent: true, sourceCardId: null },
				{ id: "u", title: bilingual("丙"), isCurrent: false, sourceCardId: null },
			],
			isPrimary: true,
			isCurrent: true,
			startDate: null,
			endDate: null,
			note: "",
			contacts: [],
			cardIds: [],
		}),
	).toBe("甲 A · 乙");
});
const row: Incoming = {
	position: 1,
	summary: { name: bilingual("甲"), roles: [], phone: "", email: "" },
	counts: { roles: 0, contacts: 0, tags: 0, note: false, photo: false },
	extras: [],
	skipped: [],
	duplicatePosition: null,
	candidates: [],
};
it("never silently merges an ambiguous record or a stale candidate", () => {
	expect(decision(row).action).toBe("new");
	expect(decision({ ...row, duplicatePosition: 2 }).action).toBe("skip");
	const match: Incoming = {
		...row,
		candidates: [{ personId: "a", displayName: "甲", headline: null, reasons: ["name"] }],
	};
	expect(decision(match).action).toBe("skip");
	expect(decision(match, "a")).toEqual({ action: "merge", position: 1, personId: "a" });
	expect(decision(match, "b").action).toBe("skip");
	expect(decision(match, "new").action).toBe("new");
});
it("sends the original import file, encoding, digest and explicit decisions", async () => {
	const file = new File(["abc"], "test.csv");
	const sha = "a".repeat(64);
	const send = vi.fn(async (path: string, init: RequestInit) => {
		const body = init.body;
		if (!(body instanceof FormData)) throw new Error("Expected multipart form");
		expect(body.get("file")).toBe(file);
		expect(body.get("encoding")).toBe("big5");
		if (path === "/api/import/preview")
			return Response.json({
				format: "generic-csv",
				encoding: "big5",
				contacts: [row],
				fileSha256: sha,
				unmappedColumns: [],
			});
		expect(path).toBe("/api/import/apply");
		expect(body.get("fileSha256")).toBe(sha);
		expect(body.get("decisions")).toBe(JSON.stringify([decision(row)]));
		return Response.json({
			created: [{ personId: "a", position: 1 }],
			skipped: [],
			failed: [],
			merged: [],
		});
	});
	vi.stubGlobal("fetch", send);
	const preview = await previewImport(file, "big5");
	expect((await applyImport(file, preview, [decision(row)])).created[0]?.personId).toBe("a");
	expect(() => applyImport(file, preview, [decision(row), decision(row)])).toThrow();
});
const inspection: Inspection = {
	manifest: {
		format: "my-network-backup",
		version: 1,
		createdAt: "2026-01-01T00:00:00Z",
		appVersion: "1",
		schemaVersion: "1",
		tables: [],
		blobs: { count: 0, bytes: 0 },
		missingBlobs: [],
		picturesIncluded: false,
	},
	uploadId: "a".repeat(22),
	expiresAt: "2026-01-01T01:00:00Z",
};
it("checks dashboard counts and preserves explicitly excluded pictures", () => {
	const counts = { people: 0, cards: 0, organizations: 0, tags: 4, peopleWithFace: 0 };
	expect(occupied({ counts, self: null })).toBe(false);
	expect(occupied({ counts: { ...counts, cards: 1 }, self: null })).toBe(true);
	expect(pictureStatus(inspection)).toBe(false);
	expect(
		pictureStatus({
			...inspection,
			manifest: {
				...inspection.manifest,
				picturesIncluded: undefined,
				tables: [{ name: "blob", rows: 2, sha256: "a".repeat(64) }],
			},
		}),
	).toBe(false);
	expect(
		pictureStatus({
			...inspection,
			manifest: {
				...inspection.manifest,
				picturesIncluded: undefined,
				blobs: { count: 1, bytes: 15 },
			},
		}),
	).toBe(true);
});
it("displays server limits, expiry and conflict details", () => {
	const t = translate.bind(null, "en");
	expect(
		uploadError(new ApiError("payload_too_large", "large", 413, { maxBytes: 1024 }), t),
	).toContain("1 KiB");
	expect(uploadError(new ApiError("not_found", "gone", 404), t)).toContain("expired");
	expect(uploadError(new ApiError("conflict", "schema mismatch", 409), t)).toContain(
		"matching schema",
	);
	expect(uploadError(new ApiError("network", "failed", 0), t)).toContain("interrupted");
});
it("explains replaced and concurrent backup inspections in both languages", () => {
	for (const language of ["en", "zh-TW"] as const) {
		const t = translate.bind(null, language);
		const replaced = new ApiError("not_found", "gone", 404, { reason: "backup_replaced" });
		const busy = new ApiError("conflict", "busy", 409, { reason: "backup_inspection_busy" });
		expect(uploadError(replaced, t)).toContain(language === "en" ? "newer inspection" : "取代");
		expect(uploadError(busy, t)).toContain(language === "en" ? "in progress" : "檢查中");
	}
});
it("explains restore expansion limits in both languages", () => {
	for (const language of ["en", "zh-TW"] as const) {
		const message = (reason: string) =>
			uploadError(
				new ApiError("bad_request", "refused", 400, { reason, maxBytes: 4194304, maxRatio: 100 }),
				translate.bind(null, language),
			);
		expect(message("backup_expanded_size")).toContain(
			language === "en" ? "uncompressed" : "解壓縮",
		);
		expect(message("backup_compression_ratio")).toContain(
			language === "en" ? "compression ratio" : "壓縮比",
		);
	}
});
it("explains newer and unknown backup schemas in both languages", () => {
	for (const language of ["en", "zh-TW"] as const) {
		const t = translate.bind(null, language);
		const message = (reason: string) =>
			uploadError(new ApiError("conflict", "refused", 409, { reason }), t);
		expect(message("backup_newer")).toContain(language === "en" ? "newer" : "較新版");
		expect(message("backup_unknown_schema")).toContain(language === "en" ? "unknown" : "無法辨識");
	}
});
it("stages the file with progress and commits via JSON without uploading a second time", async () => {
	const input = {
		signal: new AbortController().signal,
		file: new File(["abc"], "test.zip"),
		progress: vi.fn(),
	};
	class UploadRequest {
		status = 200;
		response = {
			...inspection.manifest,
			uploadId: inspection.uploadId,
			expiresAt: inspection.expiresAt,
			upgradeTo: "2",
		};
		upload: { onprogress?: (event: Partial<ProgressEvent>) => void } = {};
		onload?: () => void;
		onloadend?: () => void;
		open(method: string, path: string) {
			expect([method, path]).toEqual(["POST", "/api/backup/inspect"]);
		}
		send(body: FormData) {
			expect(body.get("backup")).toBe(input.file);
			this.upload.onprogress?.({ lengthComputable: true, loaded: 5, total: 10 });
			this.onload?.();
			this.onloadend?.();
		}
	}
	vi.stubGlobal("XMLHttpRequest", UploadRequest);
	const staged = await inspectBackup(input);
	expect(staged).toMatchObject({
		uploadId: inspection.uploadId,
		expiresAt: inspection.expiresAt,
		upgradeTo: "2",
		manifest: { schemaVersion: "1" },
	});
	expect(input.progress).toHaveBeenCalledWith(50);
	const report = {
		createdAt: inspection.manifest.createdAt,
		appVersion: "1",
		rows: { person: 1 },
		blobsWritten: 0,
		blobsSkipped: 0,
		missingBlobs: 0,
		picturesIncluded: false,
		aiKeyCleared: true,
		googleCredentialsCleared: false,
	};
	const send = vi.fn(async () => Response.json(report));
	vi.stubGlobal("fetch", send);
	expect(await restoreBackup(input, staged)).toEqual(report);
	expect(send).toHaveBeenCalledWith(
		"/api/backup/restore",
		expect.objectContaining({
			body: JSON.stringify({ uploadId: inspection.uploadId }),
			method: "POST",
		}),
	);
	await expect(inspectBackup({ ...input, signal: AbortSignal.abort() })).rejects.toMatchObject({
		name: "AbortError",
	});
});
it("decodes preview overflow and surfaces HTTP errors", async () => {
	vi.stubGlobal(
		"fetch",
		vi
			.fn()
			.mockResolvedValueOnce(
				new Response("<svg/>", {
					headers: { "X-Card-Overflow": encodeURIComponent(JSON.stringify(["甲"])) },
				}),
			)
			.mockResolvedValueOnce(
				Response.json({ error: { code: "not_found", message: "missing" } }, { status: 404 }),
			),
	);
	const signal = new AbortController().signal;
	const result = await cardPreview("/preview", signal);
	expect(result.overflow).toEqual(["甲"]);
	expect(await result.image.text()).toBe("<svg/>");
	await expect(cardPreview("/missing", signal)).rejects.toMatchObject({ message: "missing" });
});
it("validates thresholds before sending and parses AI key status without a secret", async () => {
	const send = vi.fn(async () => Response.json({ ...ai, apiKey: "excluded" }));
	vi.stubGlobal("fetch", send);
	expect(() => admin.face({ suggestThreshold: 0.8, strongThreshold: 0.4, base: null })).toThrow();
	const input = { ...aiForm(ai, aiDraft(ai)).input, base: null };
	expect(await admin.ai(input)).toEqual(ai);
	expect(send).toHaveBeenCalledWith(
		"/api/settings/ai",
		expect.objectContaining({ method: "PUT", body: JSON.stringify(input) }),
	);
});

it("recognizes browser and OS before shortening unknown device strings", () => {
	expect(deviceLabel("Mozilla (Windows NT 10.0) Chrome/140 Safari/537 Edg/140")).toBe(
		"Edge · Windows",
	);
	expect(deviceLabel("Mozilla (iPhone) Version/20 Mobile Safari/605")).toBe("Safari · iOS");
	expect(deviceLabel("Mozilla (X11 Linux) Firefox/133")).toBe("Firefox · Linux");
	expect(deviceLabel("Unknown")).toBe("Unknown");
	expect(deviceLabel("x".repeat(90))).toBe(`${"x".repeat(71)}…`);
});
