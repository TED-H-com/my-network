import type { z } from "zod";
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
	sameSettingField,
} from "../../../shared/api.ts";
import { joinBilingual } from "../../../shared/bilingual.ts";
import type { Identity } from "../../../shared/model.ts";
import type { AiProvider, UiLanguage } from "../../../shared/vocab.ts";
import type { Inspection, Report } from "../../data/admin.ts";
import { ApiError } from "../../data/client.ts";
import { errorText } from "../../data/errors.ts";
import type { TranslateFn } from "../../i18n/index.tsx";

export const limitFields = ["monthlyCalls", "monthlyTokens", "warningPercent"] as const;
export type LimitDraft = SettingsDraft<Record<keyof AiLimits, string>>;

function limitStrings(limits: AiLimits) {
	return {
		monthlyCalls: String(limits.monthlyCalls ?? ""),
		monthlyTokens: String(limits.monthlyTokens ?? ""),
		warningPercent: String(limits.warningPercent),
	};
}

export function editLimit(draft: LimitDraft, limits: AiLimits, key: keyof AiLimits, value: string) {
	return editSettings(draft, limitStrings(limits), { [key]: value });
}

export function settingConflict<T>(error: Error | null, reason: string, schema: z.ZodType<T>) {
	if (error instanceof ApiError && error.code === "conflict" && error.reason === reason)
		return schema.safeParse(error.details.stored).data;
	return undefined;
}

export function limitConflict(error: Error | null) {
	return settingConflict(error, "limits_changed", aiLimitValuesSchema);
}

export type SettingsDraft<T> = { [K in keyof T]?: { base: T[K]; value: T[K] } };

// Only edited fields shadow live data. Pin related fields when the action targets
// a specific connection or deliberately replaces both calibration thresholds.
export function editSettings<T extends object>(
	draft: SettingsDraft<T>,
	stored: T,
	patch: Partial<T>,
	pin: (keyof T)[] = [],
) {
	const next = { ...draft };
	for (const key of Object.keys(patch) as (keyof T)[]) {
		const value = patch[key] as T[keyof T];
		const edit = draft[key];
		if (!pin.includes(key) && sameSettingField(value, stored[key])) delete next[key];
		else next[key] = { base: edit ? edit.base : stored[key], value };
	}
	return next;
}

export function reconcileSettings<T extends object>(
	stored: T,
	draft: SettingsDraft<T>,
	refused?: T,
) {
	const value = { ...stored };
	const changed = new Set<keyof T>();
	for (const key of Object.keys(stored) as (keyof T)[]) {
		const edit = draft[key];
		if (edit) value[key] = edit.value;
		const differs = !sameSettingField(value[key], stored[key]);
		if (
			refused
				? differs || !sameSettingField(refused[key], stored[key])
				: edit && differs && !sameSettingField(edit.base, stored[key])
		)
			changed.add(key);
	}
	return { value, changed };
}

export function reconcileLimits(limits: AiLimits, draft: LimitDraft, refusedBase?: AiLimits) {
	const fields = limitStrings(limits);
	const { value: form, changed: keys } = reconcileSettings(
		fields,
		draft,
		refusedBase && limitStrings(refusedBase),
	);
	const changed: Partial<typeof form> = {};
	for (const key of keys) changed[key] = fields[key];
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
export function aiBase({ provider, model, baseUrl }: AiSettingsView) {
	return { provider, model, baseUrl };
}

export function aiDraft(view: AiSettingsView) {
	return {
		provider: view.provider,
		serverProvider: view.provider,
		model: view.model,
		modelTyped: false,
		baseUrl: view.baseUrl ?? "",
		key: "",
		clear: false,
	};
}

// A typed credential must stay with the provider and server the owner chose.
export function aiEdit(
	view: AiSettingsView,
	value: ReturnType<typeof aiDraft>,
	patch: Partial<typeof value>,
) {
	const next = { ...value, ...patch };
	const { provider, baseUrl, serverProvider } = next;
	const pin: (keyof typeof value)[] =
		next.key || next.clear || baseUrl !== (view.baseUrl ?? "") || provider !== view.provider
			? ["provider", "baseUrl", "serverProvider"]
			: [];
	if (patch.model === view.model && provider === view.provider)
		patch = { ...patch, modelTyped: false };
	return { patch: { ...patch, provider, baseUrl, serverProvider }, pin };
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
		serverProvider: provider,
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
		: provider && provider === draft.serverProvider
			? draft.baseUrl || null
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
