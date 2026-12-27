import {
	type AiLimits,
	type AiSettingsView,
	aiSettingsInputSchema,
	type Dashboard,
	exportQuerySchema,
	type ImportDecision,
	type ImportPreview,
	type Settings,
	sameAiServer,
} from "../../../shared/api.ts";
import { joinBilingual } from "../../../shared/bilingual.ts";
import type { Identity } from "../../../shared/model.ts";
import type { AiProvider, UiLanguage } from "../../../shared/vocab.ts";
import type { Inspection, Report } from "../../data/admin.ts";
import { ApiError } from "../../data/client.ts";
import type { TranslateFn } from "../../i18n/index.tsx";

export const limitFields = ["monthlyCalls", "monthlyTokens", "warningPercent"] as const;
export type LimitDraft = Partial<Record<keyof AiLimits, { base: string; value: string }>>;

// Remember what was stored when each edit began, even when that value was blank.
export function editLimit(draft: LimitDraft, limits: AiLimits, key: keyof AiLimits, value: string) {
	const next = { ...draft };
	const stored = String(limits[key] ?? "");
	if (value === stored) delete next[key];
	else next[key] = { base: draft[key]?.base ?? stored, value };
	return next;
}

export function reconcileLimits(limits: AiLimits, draft: LimitDraft) {
	const form = { monthlyCalls: "", monthlyTokens: "", warningPercent: "" };
	const changed: Partial<typeof form> = {};
	for (const key of limitFields) {
		const stored = String(limits[key] ?? "");
		const edit = draft[key];
		form[key] = edit?.value ?? stored;
		if (edit && stored !== edit.base && stored !== edit.value) changed[key] = stored;
	}
	return { form, changed };
}

export function bytes(value: number | null) {
	if (value === null) return "—";
	const unit = value < 1024 ? 0 : Math.min(4, Math.floor(Math.log2(value) / 10));
	return `${Number((value / 1024 ** unit).toFixed(2))} ${["B", "KiB", "MiB", "GiB", "TiB"][unit]}`;
}
export function mcpConfig(origin: string, token: string) {
	return JSON.stringify(
		{
			mcpServers: {
				"my-network": {
					type: "http",
					url: new URL("/api/mcp", origin).href,
					headers: { Authorization: `Bearer ${token}` },
				},
			},
		},
		null,
		2,
	);
}
export function aiDraft(view: AiSettingsView) {
	return {
		provider: view.provider,
		model: view.model,
		modelTyped: false,
		baseUrl: view.baseUrl ?? "",
		key: "",
		clear: false,
	};
}

/**
 * A model id belongs to its provider. Choosing a provider fills in its default model, or the saved
 * model and address when the saved provider is chosen again; only an id the owner typed stays.
 */
export function changeProvider(
	draft: ReturnType<typeof aiDraft>,
	provider: AiProvider | null,
	models: Settings["aiModels"],
	saved: AiSettingsView,
) {
	const keep = draft.modelTyped && draft.model.trim() !== "";
	const back = provider !== null && provider === saved.provider;
	const fallback = provider && ((back && saved.model) || models[provider].default);
	return {
		provider,
		model: keep ? draft.model : (fallback ?? ""),
		modelTyped: keep,
		key: "",
		baseUrl: back ? (saved.baseUrl ?? "") : "",
		clear: false,
	};
}

export function modelSuggestions(models: Settings["aiModels"][AiProvider], language: UiLanguage) {
	return models.suggested.map(({ id, note }) => ({
		id,
		note: language === "en" ? note.en : note.zh,
	}));
}

export function filterModels(models: string[], search: string) {
	const query = search.trim().toLowerCase();
	return models.filter((id) => id.toLowerCase().includes(query));
}

export function aiForm(view: AiSettingsView, draft: ReturnType<typeof aiDraft>) {
	const { provider, model, key, clear } = draft;
	const compatible = provider === "openai-compatible";
	const baseUrl = compatible
		? draft.baseUrl.trim().replace(/\/+$/, "")
		: provider && provider === view.provider
			? view.baseUrl
			: null;
	const changed = !sameAiServer(view, { provider, baseUrl });
	// A stored credential must never follow a provider or endpoint change.
	const apiKey = !provider || clear ? "" : key.trim() || (changed ? "" : null);
	const input = { provider, model: provider ? model.trim() : "", baseUrl, apiKey };
	const invalidUrl =
		compatible && (!baseUrl || !aiSettingsInputSchema.shape.baseUrl.safeParse(baseUrl).success);
	const keepsKey = apiKey === null && view.hasApiKey;
	const missingKey = Boolean(provider && !compatible && !apiKey && !keepsKey && !clear);
	return {
		input,
		invalidUrl,
		missingKey,
		valid:
			!invalidUrl &&
			!missingKey &&
			(!provider || !!model.trim()) &&
			aiSettingsInputSchema.safeParse(input).success,
		replace: view.hasApiKey && apiKey !== null,
		addressChanged: view.hasApiKey && provider === view.provider && changed,
	};
}
export function readFilter(search: string) {
	const params = Object.fromEntries(new URLSearchParams(search));
	return exportQuerySchema.safeParse(params);
}
export function occupied({ counts, self }: Pick<Dashboard, "counts" | "self">) {
	return !!(self || counts.people || counts.cards || counts.organizations);
}
export function pictureStatus(inspection: Inspection, report?: Report) {
	const { manifest } = inspection;
	return (
		report?.picturesIncluded ??
		manifest.picturesIncluded ??
		(manifest.blobs.count > 0 || manifest.missingBlobs.length > 0
			? true
			: manifest.tables.some((table) => table.name === "blob" && table.rows > 0)
				? false
				: null)
	);
}
export function uploadError(error: Error | null, t: TranslateFn) {
	if (!(error instanceof ApiError)) return undefined;
	if (error.reason === "backup_replaced") return t("admin.backupReplaced");
	if (error.reason === "backup_inspection_busy") return t("admin.backupInspectionBusy");
	if (error.reason === "backup_newer") return t("admin.backupNewer");
	if (error.reason === "backup_unknown_schema") return t("admin.backupUnknown");
	const limit = error.details.maxBytes;
	if (error.reason === "backup_expanded_size" && typeof limit === "number")
		return t("admin.backupExpandedSize", { limit: bytes(limit) });
	if (error.reason === "backup_compression_ratio" && typeof error.details.maxRatio === "number")
		return t("admin.backupCompressionRatio", { ratio: error.details.maxRatio });
	if (error.status === 413)
		return typeof limit === "number"
			? t("admin.tooLarge", { limit: bytes(limit) })
			: t("admin.large");
	if (error.status === 404) return t("admin.expired");
	if (error.status === 409) return t("admin.conflict", { message: error.message });
	if (error.status === 0) return t("admin.network");
	return undefined;
}

export type Incoming = ImportPreview["contacts"][number];
export function decision(row: Incoming, value?: string): ImportDecision {
	const position = row.position;
	if (value === undefined)
		value = row.candidates.length || row.duplicatePosition !== null ? "skip" : "new";
	if (value === "new") return { position, action: "new" };
	const match = row.candidates.find((c) => value === c.personId);
	return match
		? { position, action: "merge", personId: match.personId }
		: { position, action: "skip" };
}
export function roleName(role: Identity) {
	return [
		role.organization && joinBilingual(role.organization.name),
		joinBilingual(role.department),
		...role.titles.filter((item) => item.isCurrent).map((item) => joinBilingual(item.title)),
	]
		.filter(Boolean)
		.join(" · ");
}

export function deviceLabel(agent: string) {
	const browser = [
		[/Edg(?:A|iOS)?\//, "Edge"],
		[/OPR\//, "Opera"],
		[/SamsungBrowser\//, "Samsung Internet"],
		[/Firefox\/|FxiOS\//, "Firefox"],
		[/Chrome\/|CriOS\//, "Chrome"],
		[/Version\/.+Safari\//, "Safari"],
	] as const;
	const system = [
		[/Android/, "Android"],
		[/iPhone|iPod/, "iOS"],
		[/iPad/, "iPadOS"],
		[/Windows/, "Windows"],
		[/CrOS/, "ChromeOS"],
		[/Macintosh/, "macOS"],
		[/Linux/, "Linux"],
	] as const;
	const app = browser.find(([re]) => re.test(agent))?.[1];
	const os = system.find(([re]) => re.test(agent))?.[1];
	return app && os ? `${app} · ${os}` : agent.length > 72 ? `${agent.slice(0, 71)}…` : agent;
}
