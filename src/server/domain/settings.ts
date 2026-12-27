import type { CountryCode } from "libphonenumber-js/max";
import { z } from "zod";
import {
	type AiLimits,
	type AiLimitsInput,
	type AiSettingsInput,
	aiLimitsSchema,
	faceSettingsSchema,
	preferencesSchema,
	sameAiServer,
} from "../../shared/api.ts";
import { AppError } from "../../shared/errors.ts";
import { googleOptionsSchema, googleResultSchema } from "../../shared/google.ts";
import { AI_PROVIDERS } from "../../shared/vocab.ts";
import type { LlmSettings } from "../ai/types.ts";
import type { AppContext } from "../context.ts";
import type { Queryable } from "../db/schema.ts";
import { writeTransaction } from "../db/util.ts";
import { decryptSecret, encryptSecret } from "../secrets.ts";
import { isCountryCode } from "./normalize.ts";

export {
	type AiSettingsInput,
	aiSettingsInputSchema,
	type FaceSettings,
	faceSettingsSchema,
	type Preferences,
	preferencesSchema,
} from "../../shared/api.ts";

/**
 * Settings the owner changes in the app, stored as one JSON value per key. Each key has a schema
 * with defaults, so a missing or older value always reads as a complete, valid object.
 */

const storedAiSchema = z.object({
	provider: z.enum(AI_PROVIDERS).nullable().default(null),
	model: z.string().default(""),
	baseUrl: z.string().nullable().default(null),
	apiKeyEncrypted: z.string().nullable().default(null),
});

const SCHEMAS = {
	googleAuth: z.object({
		clientEncrypted: z.string().nullable().default(null),
		refreshEncrypted: z.string().nullable().default(null),
		email: z.email().nullable().default(null),
		reconnect: z.boolean().default(false),
	}),
	googleOptions: googleOptionsSchema,
	googleRun: z.object({
		linkEmail: z.email().nullable().default(null),
		pending: z.number().default(0),
		last: googleResultSchema.nullable().default(null),
	}),

	preferences: preferencesSchema,
	ai: storedAiSchema,
	aiLimits: aiLimitsSchema,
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

export function saveAiLimits(
	ctx: Pick<AppContext, "db" | "now">,
	{ base, ...limits }: AiLimitsInput,
): Promise<AiLimits> {
	return writeTransaction(ctx.db, async (tx) => {
		if (base !== null) {
			const stored = await readSetting(tx, "aiLimits");
			if (
				base.monthlyCalls !== stored.monthlyCalls ||
				base.monthlyTokens !== stored.monthlyTokens ||
				base.warningPercent !== stored.warningPercent
			) {
				throw new AppError("conflict", "AI limits changed while you were editing.", {
					details: { reason: "limits_changed", stored },
				});
			}
		}
		await writeSetting(tx, ctx.now().toISOString(), "aiLimits", limits);
		return limits;
	});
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
	let apiKeyEncrypted = stored.apiKeyEncrypted;
	if (input.apiKey !== null) {
		apiKeyEncrypted =
			input.apiKey.trim() === "" ? null : encryptSecret(ctx.masterKey, input.apiKey.trim());
	} else if (!sameAiServer(stored, input)) {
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
