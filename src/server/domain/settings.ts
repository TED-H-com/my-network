import type { CountryCode } from "libphonenumber-js/max";
import { z } from "zod";
import {
	type AiBase,
	type AiSettingsInput,
	aiLimitsSchema,
	faceSettingsSchema,
	followupSignaturesSchema,
	jsonTextSchema,
	preferencesSchema,
	SIGNATURE_COUNT,
	sameAiServer,
	sameSettingField,
} from "../../shared/api.ts";
import { AppError } from "../../shared/errors.ts";
import {
	googleOptionsSchema,
	googleReceiveSchema,
	googleResultSchema,
} from "../../shared/google.ts";
import { linePutSchema, menuFields } from "../../shared/line.ts";
import { AI_PROVIDERS } from "../../shared/vocab.ts";
import type { LlmSettings } from "../ai/types.ts";
import type { AppContext } from "../context.ts";
import type { Queryable } from "../db/schema.ts";
import { writeTransaction } from "../db/util.ts";
import { exclusiveGoogle } from "../google/lease.ts";
import { botSchema } from "../line/info.ts";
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
 * Settings the owner changes in the app, stored as one JSON value per key.
 * Signature history has a dedicated reader because an invalid list must survive hand-off.
 */

const storedAiSchema = z.object({
	provider: z.enum(AI_PROVIDERS).nullable().default(null),
	model: z.string().default(""),
	baseUrl: z.string().nullable().default(null),
	apiKeyEncrypted: z.string().nullable().default(null),
});

const lineLink = z.object({
	enabled: z.boolean().default(false),
	userId: z.string().nullable().default(null),
});
export const storedLineSchema = z.object({
	version: z.uuid().nullable().default(null),
	installation: z.uuid().nullable().default(null),
	enabled: z.boolean().default(false),
	channelId: linePutSchema.shape.channelId.default(""),
	channelSecretEncrypted: z.string().nullable().default(null),
	webhook: lineLink.prefault({}),
	liff: lineLink
		.extend({
			loginChannelId: linePutSchema.shape.liff.shape.loginChannelId.default(""),
			liffId: linePutSchema.shape.liff.shape.liffId.default(""),
		})
		.prefault({}),
	...menuFields.shape,
	bot: botSchema.nullable().default(null),
});
export type StoredLine = z.infer<typeof storedLineSchema>;

const SCHEMAS = {
	scheduledBackups: z.object({
		enabled: z.boolean().default(false),
		includePhotos: z.boolean().default(true),
	}),
	followupSignatures: followupSignaturesSchema,
	followupWording: z.strictObject({ enabled: z.boolean().default(false) }),
	line: storedLineSchema,
	googleAuth: z.object({
		clientEncrypted: z.string().nullable().default(null),
		refreshEncrypted: z.string().nullable().default(null),
		email: z.email().nullable().default(null),
		reconnect: z.boolean().default(false),
	}),
	googleOptions: googleOptionsSchema,
	googleRun: z.object({
		generation: z.int().nonnegative().default(0),
		linkEmail: z.email().nullable().default(null),
		pending: z.number().default(0),
		last: googleResultSchema.nullable().default(null),
		lastReceive: googleReceiveSchema.optional(),
		importRead: z.object({ email: z.email(), emptyAt: z.string().optional() }).optional(),
		unlinkedRead: googleReceiveSchema
			.pick({ unlinked: true, fullReadAt: true })
			.required()
			.optional(),
		syncToken: z.string().optional(),
		syncParams: z.string().optional(),
		dailyDay: z.string().optional(),
	}),

	preferences: preferencesSchema,
	ai: storedAiSchema,
	aiLimits: aiLimitsSchema,
	research: z.object({ enabled: z.boolean().default(false) }),
	face: faceSettingsSchema,
} as const;
type SettingKey = keyof typeof SCHEMAS;
type SettingValue<K extends SettingKey> = z.infer<(typeof SCHEMAS)[K]>;

function settingRow(db: Queryable, key: SettingKey) {
	return db.selectFrom("setting").select("value_json").where("key", "=", key).executeTakeFirst();
}

export async function readSetting<K extends Exclude<SettingKey, "followupSignatures">>(
	db: Queryable,
	key: K,
): Promise<SettingValue<K>> {
	const row = await settingRow(db, key);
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

export async function readFollowupSignatures(db: Queryable) {
	const row = await settingRow(db, "followupSignatures");
	if (!row) return { signatures: [] };
	const parsed = jsonTextSchema.pipe(followupSignaturesSchema).safeParse(row.value_json);
	return parsed.success ? parsed.data : { unreadable: true as const };
}

/** Serialize the read and write so two hand-offs cannot lose a signature. */
export function updateFollowupSignatures(ctx: AppContext, text: string | null) {
	return writeTransaction(ctx.db, async (tx) => {
		let signatures: string[] = [];
		if (text !== null) {
			const history = await readFollowupSignatures(tx);
			if ("unreadable" in history) {
				throw new AppError("conflict", "The saved signatures could not be read.", {
					details: { reason: "signatures_unreadable" },
				});
			}
			signatures = [text, ...history.signatures.filter((s) => s !== text)].slice(
				0,
				SIGNATURE_COUNT,
			);
		}
		await writeSetting(tx, ctx.now().toISOString(), "followupSignatures", { signatures });
		return { signatures };
	});
}

const forms = {
	scheduledBackups: ["scheduled_backups_changed", "Scheduled backups"],
	research: ["research_changed", "Background research"],
	followupWording: ["wording_changed", "Follow-up wording"],
	aiLimits: ["limits_changed", "AI limits"],
	ai: ["ai_changed", "AI settings"],
	face: ["face_changed", "Face thresholds"],
	preferences: ["preferences_changed", "Preferences"],
	googleOptions: ["google_options_changed", "Google options"],
} as const;

// Both objects have been parsed against complete schemas. Compare each JSON value,
// including the contents of a tag selection. Only public fields belong in stored.
function compareBase<T extends object>(key: keyof typeof forms, base: T | null, stored: T) {
	if (base === null) return;
	for (const field of Object.keys(stored) as (keyof T)[]) {
		if (!sameSettingField(base[field], stored[field])) {
			const [reason, name] = forms[key];
			throw new AppError("conflict", `${name} changed while you were editing.`, {
				details: { reason, stored },
			});
		}
	}
}

export function saveSettingForm<K extends Exclude<keyof typeof forms, "ai">>(
	ctx: AppContext,
	key: K,
	values: SettingValue<K>,
	base: SettingValue<K> | null,
): Promise<SettingValue<K>> {
	return writeTransaction(ctx.db, async (tx) => {
		if (base !== null) compareBase(key, base, await readSetting(tx, key));
		const save = () => writeSetting(tx, ctx.now().toISOString(), key, values);
		// Serialize short edits before taking the Google lease, so competing forms
		// see the committed selection. An active send still excludes the write.
		if (key === "googleOptions") await exclusiveGoogle({ ...ctx, db: tx }, save);
		else await save();
		return values;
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
	base: AiBase | null = null,
): Promise<AiSettingsView> {
	if (ctx.config.ai.provider !== null) {
		throw new AppError(
			"conflict",
			"The AI provider is set through environment variables and cannot be changed here",
		);
	}
	return writeTransaction(ctx.db, async (tx) => {
		const stored = await readSetting(tx, "ai");
		const { provider, model, baseUrl } = stored;
		compareBase("ai", base, { provider, model, baseUrl });
		let apiKeyEncrypted = stored.apiKeyEncrypted;
		if (input.apiKey !== null) {
			apiKeyEncrypted =
				input.apiKey.trim() === "" ? null : encryptSecret(ctx.masterKey, input.apiKey.trim());
		} else if (!sameAiServer(stored, input)) {
			apiKeyEncrypted = null;
		}
		await writeSetting(tx, ctx.now().toISOString(), "ai", {
			provider: input.provider,
			model: input.model,
			baseUrl: input.baseUrl?.replace(/\/+$/, "") ?? null,
			apiKeyEncrypted,
		});
		return getAiSettingsView({ config: ctx.config, db: tx });
	});
}
