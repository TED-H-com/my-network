import {
	type AiLimits,
	type AiSettingsView,
	aiLimitValuesSchema,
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
import { errorText } from "../../data/errors.ts";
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

export function limitConflict(error: Error | null) {
	if (error instanceof ApiError && error.code === "conflict" && error.reason === "limits_changed")
		return aiLimitValuesSchema.safeParse(error.details.stored).data;
	return undefined;
}

export function reconcileLimits(limits: AiLimits, draft: LimitDraft, refusedBase?: AiLimits) {
	const form = { monthlyCalls: "", monthlyTokens: "", warningPercent: "" };
	const changed: Partial<typeof form> = {};
	for (const key of limitFields) {
		const stored = String(limits[key] ?? "");
		const edit = draft[key];
		form[key] = edit?.value ?? stored;
		// On refusal, also identify untouched fields that changed, such as a new pause.
		if (refusedBase) {
			if (limits[key] !== refusedBase[key] || stored !== form[key]) changed[key] = stored;
		} else if (edit && stored !== edit.base && stored !== edit.value) changed[key] = stored;
	}
	const parse = (s: string) => (/^\d+$/.test(s) ? Number(s) : Number.NaN);
	const input = {
		monthlyCalls: form.monthlyCalls === "" ? null : parse(form.monthlyCalls),
		monthlyTokens: form.monthlyTokens === "" ? null : parse(form.monthlyTokens),
		warningPercent: parse(form.warningPercent),
		base: limits,
	};
	return { form, changed, input };
}

export { bytes } from "../../i18n/format.ts";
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
export function uploadError(error: Error, t: TranslateFn) {
	return errorText(t, error, {
		payload_too_large: "admin.large",
		not_found: "admin.expired",
		conflict: "admin.conflict",
		network: "admin.network",
	});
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
