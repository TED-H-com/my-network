import type { CountryCode } from "libphonenumber-js/max";
import { z } from "zod";
import { AppError } from "../../shared/errors.ts";
import { AI_PROVIDERS, UI_LANGUAGES } from "../../shared/vocab.ts";
import type { LlmSettings } from "../ai/types.ts";
import type { AppContext } from "../context.ts";
import type { Queryable } from "../db/schema.ts";
import { decryptSecret, encryptSecret } from "../secrets.ts";
import { isCountryCode } from "./normalize.ts";

/**
 * Settings the owner changes in the app, stored as one JSON value per key. Each key has a schema
 * with defaults, so a missing or older value always reads as a complete, valid object.
 */

export const preferencesSchema = z.object({
	/** Country assumed for phone numbers printed without a country code. */
	defaultRegion: z
		.string()
		.refine(isCountryCode, "must be an ISO 3166-1 alpha-2 country code")
		.default("TW"),
	language: z.enum(UI_LANGUAGES).default("zh-TW"),
});
export type Preferences = z.infer<typeof preferencesSchema>;

const storedAiSchema = z.object({
	provider: z.enum(AI_PROVIDERS).nullable().default(null),
	model: z.string().default(""),
	baseUrl: z.string().nullable().default(null),
	apiKeyEncrypted: z.string().nullable().default(null),
});

/**
 * Two thresholds, because a resemblance has two uses. Measured on the fixture portraits, 4 of 501
 * pairs of different people reach 0.363 and none reaches 0.5; of 27 pairs of the same person all
 * reach 0.363 and 19 reach 0.5. So with a few hundred people stored, almost every new face
 * resembles somebody at 0.363: enough to list where the owner is looking, too weak to interrupt.
 */
export const faceSettingsSchema = z.object({
	/**
	 * Cosine similarity from which a stored person is offered as a possible match: listed where the
	 * owner is looking, and counted as support when other details point to the same person.
	 */
	suggestThreshold: z.number().min(0).max(1).default(0.363),
	/**
	 * Cosine similarity from which a resemblance alone is put to the owner as a question. Still
	 * never applied without the owner.
	 */
	strongThreshold: z.number().min(0).max(1).default(0.5),
});
export type FaceSettings = z.infer<typeof faceSettingsSchema>;

const SCHEMAS = {
	preferences: preferencesSchema,
	ai: storedAiSchema,
	face: faceSettingsSchema,
} as const;
type SettingKey = keyof typeof SCHEMAS;
type SettingValue<K extends SettingKey> = z.infer<(typeof SCHEMAS)[K]>;

export async function readSetting<K extends SettingKey>(
	db: Queryable,
	key: K,
): Promise<SettingValue<K>> {
	const row = await db
		.selectFrom("setting")
		.select("value_json")
		.where("key", "=", key)
		.executeTakeFirst();
	let raw: unknown = {};
	if (row !== undefined) {
		try {
			raw = JSON.parse(row.value_json);
		} catch {
			raw = {};
		}
	}
	const parsed = SCHEMAS[key].safeParse(raw);
	// A value written by an older version that no longer validates falls back to the defaults.
	return (parsed.success ? parsed.data : SCHEMAS[key].parse({})) as SettingValue<K>;
}

export async function writeSetting<K extends SettingKey>(
	db: Queryable,
	at: string,
	key: K,
	value: SettingValue<K>,
): Promise<void> {
	const json = JSON.stringify(SCHEMAS[key].parse(value));
	await db
		.insertInto("setting")
		.values({ key, value_json: json, updated_at: at })
		.onConflict((conflict) =>
			conflict.column("key").doUpdateSet({ value_json: json, updated_at: at }),
		)
		.execute();
}

export async function defaultRegion(db: Queryable): Promise<CountryCode> {
	const { defaultRegion: region } = await readSetting(db, "preferences");
	return isCountryCode(region) ? region : "TW";
}

/** What the settings screen may know about the AI configuration. The key itself never leaves the server. */
export interface AiSettingsView {
	provider: (typeof AI_PROVIDERS)[number] | null;
	model: string;
	baseUrl: string | null;
	hasApiKey: boolean;
	/** True when environment variables supply the configuration, which then cannot be edited in the app. */
	fromEnvironment: boolean;
}

export async function getAiSettingsView(
	ctx: Pick<AppContext, "db" | "config">,
): Promise<AiSettingsView> {
	const env = ctx.config.ai;
	if (env.provider !== null) {
		return {
			provider: env.provider,
			model: env.model ?? "",
			baseUrl: env.baseUrl,
			hasApiKey: env.apiKey !== null,
			fromEnvironment: true,
		};
	}
	const stored = await readSetting(ctx.db, "ai");
	return {
		provider: stored.provider,
		model: stored.model,
		baseUrl: stored.baseUrl,
		hasApiKey: stored.apiKeyEncrypted !== null,
		fromEnvironment: false,
	};
}

/**
 * The effective AI configuration, with the key decrypted, or null when no provider is chosen.
 * Environment variables win over stored settings so a container can be configured from outside.
 */
export async function resolveLlmSettings(
	ctx: Pick<AppContext, "db" | "config" | "masterKey">,
): Promise<LlmSettings | null> {
	const env = ctx.config.ai;
	if (env.provider !== null) {
		return {
			provider: env.provider,
			model: env.model ?? "",
			apiKey: env.apiKey ?? "",
			baseUrl: env.baseUrl,
		};
	}
	const stored = await readSetting(ctx.db, "ai");
	if (stored.provider === null) return null;
	return {
		provider: stored.provider,
		model: stored.model,
		apiKey:
			stored.apiKeyEncrypted === null ? "" : decryptSecret(ctx.masterKey, stored.apiKeyEncrypted),
		baseUrl: stored.baseUrl,
	};
}

export const aiSettingsInputSchema = z.object({
	provider: z.enum(AI_PROVIDERS).nullable(),
	model: z.string().trim().max(200),
	baseUrl: z
		.union([z.url({ protocol: /^https?$/ }), z.literal("")])
		.nullable()
		.transform((value) => (value === "" ? null : value)),
	/** A new key replaces the stored one; `null` keeps it; an empty string removes it. */
	apiKey: z.string().max(500).nullable(),
});
export type AiSettingsInput = z.infer<typeof aiSettingsInputSchema>;

export async function saveAiSettings(
	ctx: Pick<AppContext, "db" | "config" | "masterKey" | "now">,
	input: AiSettingsInput,
): Promise<AiSettingsView> {
	if (ctx.config.ai.provider !== null) {
		throw new AppError(
			"conflict",
			"The AI provider is set through environment variables and cannot be changed here",
		);
	}
	const stored = await readSetting(ctx.db, "ai");
	const providerChanged = input.provider !== stored.provider;
	let apiKeyEncrypted = stored.apiKeyEncrypted;
	if (input.apiKey !== null) {
		apiKeyEncrypted =
			input.apiKey.trim() === "" ? null : encryptSecret(ctx.masterKey, input.apiKey.trim());
	} else if (providerChanged) {
		// A key belongs to the provider it was issued by. Never send it to a different one.
		apiKeyEncrypted = null;
	}
	await writeSetting(ctx.db, ctx.now().toISOString(), "ai", {
		provider: input.provider,
		model: input.model,
		baseUrl: input.baseUrl?.replace(/\/+$/, "") ?? null,
		apiKeyEncrypted,
	});
	return getAiSettingsView(ctx);
}
