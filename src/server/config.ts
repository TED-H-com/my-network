import { existsSync } from "node:fs";
import { isIP } from "node:net";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { AppError } from "../shared/errors.ts";
import {
	AI_PROVIDERS,
	type AiProvider,
	FACE_MODEL_MODES,
	type FaceModelMode,
} from "../shared/vocab.ts";
import { containerGateways } from "./container-gateways.ts";

export const DEFAULT_MAX_RESTORE_MB = 4096;

/**
 * Runtime configuration, read once at start from environment variables.
 *
 * Everything the owner can change in the settings screen (AI provider, model, keys) is stored in
 * the database instead; the matching environment variables only provide the initial value and
 * always win when set, so a container can be configured without touching the UI.
 */
export interface AppConfig {
	/** Directory that holds the SQLite file, blobs, models and the generated master key. */
	dataDir: string;
	host: string;
	port: number;
	/** Public origin used in links, QR codes and calendar feeds, e.g. `https://cards.example.ts.net`. */
	publicUrl: string | null;
	googleTestOrigin: string | null;
	lineTestOrigin: string | null;
	releasesTestOrigin: string | null;
	backend: "local" | "supabase";
	supabase: SupabaseConfig | null;
	/** 32-byte key (base64) that encrypts stored provider secrets. Generated on first start if unset. */
	masterKey: string | null;
	ai: AiEnvConfig;
	/** Built web client. Null when the client has not been built (API-only or Vite dev server). */
	webDir: string | null;
	/** Directory with the face model files. */
	modelDir: string;
	/** Whether missing face models are fetched (`auto`), left to the owner (`manual`) or unused. */
	faceModels: FaceModelMode;
	maxUploadBytes: number;
	maxRestoreBytes: number;
	logLevel: "debug" | "info" | "warn" | "error" | "silent";
	/** IANA time zone used for "today" in reminders and received dates. */
	timeZone: string;
	/** Addresses or CIDR ranges of reverse proxies whose forwarded headers are believed. */
	trustedProxies: string[];
	trustedProxiesSource: "default" | "container gateway" | "configured";
}

export interface SupabaseConfig {
	url: string;
	/** Service-role (secret) key. Server-side only; never sent to the browser. */
	serviceKey: string;
	/** Direct Postgres connection string. */
	dbUrl: string;
	schema: string;
	bucket: string;
	/** When set, sign-in is checked against Supabase Auth and only this address may log in. */
	ownerEmail: string | null;
}

export interface AiEnvConfig {
	provider: AiProvider | null;
	model: string | null;
	apiKey: string | null;
	baseUrl: string | null;
}

const emptyToUndefined = (value: unknown) =>
	typeof value === "string" && value.trim() === "" ? undefined : value;
const optionalText = z.preprocess(emptyToUndefined, z.string().trim().optional());

const testOrigin = z.preprocess(
	emptyToUndefined,
	z
		.string()
		.regex(/^http:\/\/127\.0\.0\.1:\d+$/)
		.optional(),
);
const envSchema = z.object({
	MYNETWORK_DATA_DIR: optionalText,
	MYNETWORK_HOST: optionalText,
	MYNETWORK_PORT: z.preprocess(
		emptyToUndefined,
		z.coerce.number().int().min(0).max(65535).optional(),
	),
	MYNETWORK_TEST_GOOGLE_ORIGIN: testOrigin,
	MYNETWORK_TEST_LINE_ORIGIN: testOrigin,
	MYNETWORK_TEST_RELEASES_ORIGIN: testOrigin,
	MYNETWORK_PUBLIC_URL: z.preprocess(emptyToUndefined, z.url().optional()),
	MYNETWORK_BACKEND: z.preprocess(emptyToUndefined, z.enum(["local", "supabase"]).optional()),
	MYNETWORK_SUPABASE_URL: z.preprocess(emptyToUndefined, z.url().optional()),
	MYNETWORK_SUPABASE_SERVICE_KEY: optionalText,
	MYNETWORK_SUPABASE_DB_URL: optionalText,
	MYNETWORK_SUPABASE_SCHEMA: z.preprocess(
		emptyToUndefined,
		z
			.string()
			.regex(/^[a-z_][a-z0-9_]*$/, "must be a lower-case SQL identifier")
			.optional(),
	),
	MYNETWORK_SUPABASE_BUCKET: optionalText,
	MYNETWORK_SUPABASE_OWNER_EMAIL: z.preprocess(emptyToUndefined, z.email().optional()),
	MYNETWORK_MASTER_KEY: optionalText,
	MYNETWORK_AI_PROVIDER: z.preprocess(emptyToUndefined, z.enum(AI_PROVIDERS).optional()),
	MYNETWORK_AI_MODEL: optionalText,
	MYNETWORK_AI_API_KEY: optionalText,
	MYNETWORK_AI_BASE_URL: z.preprocess(emptyToUndefined, z.url().optional()),
	MYNETWORK_WEB_DIR: optionalText,
	MYNETWORK_MODEL_DIR: optionalText,
	MYNETWORK_FACE_MODELS: z.preprocess(emptyToUndefined, z.enum(FACE_MODEL_MODES).optional()),
	MYNETWORK_MAX_UPLOAD_MB: z.preprocess(
		emptyToUndefined,
		z.coerce.number().min(1).max(200).optional(),
	),
	MYNETWORK_MAX_RESTORE_MB: z.preprocess(
		emptyToUndefined,
		z.coerce
			.number()
			.min(1)
			.max(Math.floor(Number.MAX_SAFE_INTEGER / 1024 ** 2))
			.optional(),
	),
	MYNETWORK_LOG_LEVEL: z.preprocess(
		emptyToUndefined,
		z.enum(["debug", "info", "warn", "error", "silent"]).optional(),
	),
	MYNETWORK_TIME_ZONE: optionalText,
	MYNETWORK_CONTAINER: z.string().optional(),
	// An explicit empty list disables trust, including loopback.
	MYNETWORK_TRUSTED_PROXIES: z.string().optional(),
});

export type ConfigOverrides = Partial<
	Pick<
		AppConfig,
		"dataDir" | "host" | "port" | "webDir" | "modelDir" | "faceModels" | "logLevel" | "publicUrl"
	>
>;

/** Root of the installed package: the nearest ancestor of this file that has a `package.json`. */
export function packageRoot(): string {
	let dir = dirname(fileURLToPath(import.meta.url));
	for (let depth = 0; depth < 8; depth++) {
		if (existsSync(join(dir, "package.json"))) return dir;
		const parent = dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}
	throw new AppError("internal", "Cannot locate the package root from the running file");
}

function absolute(path: string): string {
	return isAbsolute(path) ? path : resolve(process.cwd(), path);
}

/** `10.0.0.1`, `fd00::1`, `172.16.0.0/12` … */
function isAddressOrRange(entry: string): boolean {
	const [address = "", prefix, ...rest] = entry.split("/");
	const family = isIP(address);
	if (family === 0 || rest.length > 0) return false;
	if (prefix === undefined) return true;
	return /^\d{1,3}$/.test(prefix) && Number(prefix) <= (family === 4 ? 32 : 128);
}

function isValidTimeZone(zone: string): boolean {
	try {
		new Intl.DateTimeFormat("en", { timeZone: zone });
		return true;
	} catch {
		return false;
	}
}

export function loadConfig(
	env: Record<string, string | undefined> = process.env,
	overrides: ConfigOverrides = {},
): AppConfig {
	const parsed = envSchema.safeParse(env);
	if (!parsed.success) {
		const problems = parsed.error.issues
			.map((issue) => `${issue.path.join(".")}: ${issue.message}`)
			.join("; ");
		throw new AppError("bad_request", `Invalid configuration: ${problems}`);
	}
	const e = parsed.data;

	const backend = e.MYNETWORK_BACKEND ?? "local";
	let supabase: SupabaseConfig | null = null;
	if (backend === "supabase") {
		const missing = (
			[
				"MYNETWORK_SUPABASE_URL",
				"MYNETWORK_SUPABASE_SERVICE_KEY",
				"MYNETWORK_SUPABASE_DB_URL",
			] as const
		).filter((name) => e[name] === undefined);
		if (missing.length > 0) {
			throw new AppError(
				"bad_request",
				`MYNETWORK_BACKEND=supabase also needs: ${missing.join(", ")}`,
			);
		}
		supabase = {
			url: e.MYNETWORK_SUPABASE_URL as string,
			serviceKey: e.MYNETWORK_SUPABASE_SERVICE_KEY as string,
			dbUrl: e.MYNETWORK_SUPABASE_DB_URL as string,
			schema: e.MYNETWORK_SUPABASE_SCHEMA ?? "mynetwork",
			bucket: e.MYNETWORK_SUPABASE_BUCKET ?? "my-network",
			ownerEmail: e.MYNETWORK_SUPABASE_OWNER_EMAIL?.toLowerCase() ?? null,
		};
	}

	const timeZone = e.MYNETWORK_TIME_ZONE ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
	if (!isValidTimeZone(timeZone)) {
		throw new AppError("bad_request", `MYNETWORK_TIME_ZONE is not a known time zone: ${timeZone}`);
	}

	const configured = e.MYNETWORK_TRUSTED_PROXIES;
	const gateways =
		configured === undefined && e.MYNETWORK_CONTAINER === "1" ? containerGateways() : [];
	const trustedProxies =
		configured === undefined
			? [...new Set(["127.0.0.1", "::1", ...gateways])]
			: configured
					.split(",")
					.map((entry) => entry.trim())
					.filter((entry) => entry !== "");
	const badProxy = trustedProxies.find((entry) => !isAddressOrRange(entry));
	if (badProxy !== undefined) {
		throw new AppError(
			"bad_request",
			`MYNETWORK_TRUSTED_PROXIES has an entry that is neither an address nor a CIDR range: ${badProxy}`,
		);
	}

	const dataDir = absolute(overrides.dataDir ?? e.MYNETWORK_DATA_DIR ?? "./data");
	const defaultWebDir = join(packageRoot(), "dist", "web");
	const requestedWebDir = overrides.webDir ?? e.MYNETWORK_WEB_DIR;
	const webDir =
		requestedWebDir === undefined || requestedWebDir === null
			? existsSync(join(defaultWebDir, "index.html"))
				? defaultWebDir
				: null
			: absolute(requestedWebDir);

	return {
		dataDir,
		host: overrides.host ?? e.MYNETWORK_HOST ?? "127.0.0.1",
		port: overrides.port ?? e.MYNETWORK_PORT ?? 8787,
		lineTestOrigin: e.MYNETWORK_TEST_LINE_ORIGIN ?? null,
		releasesTestOrigin: e.MYNETWORK_TEST_RELEASES_ORIGIN ?? null,
		googleTestOrigin: e.MYNETWORK_TEST_GOOGLE_ORIGIN ?? null,
		publicUrl: (overrides.publicUrl ?? e.MYNETWORK_PUBLIC_URL ?? null)?.replace(/\/+$/, "") ?? null,
		backend,
		supabase,
		masterKey: e.MYNETWORK_MASTER_KEY ?? null,
		ai: {
			provider: e.MYNETWORK_AI_PROVIDER ?? null,
			model: e.MYNETWORK_AI_MODEL ?? null,
			apiKey: e.MYNETWORK_AI_API_KEY ?? null,
			baseUrl: e.MYNETWORK_AI_BASE_URL?.replace(/\/+$/, "") ?? null,
		},
		webDir,
		modelDir: absolute(overrides.modelDir ?? e.MYNETWORK_MODEL_DIR ?? join(dataDir, "models")),
		faceModels: overrides.faceModels ?? e.MYNETWORK_FACE_MODELS ?? "auto",
		maxUploadBytes: Math.round((e.MYNETWORK_MAX_UPLOAD_MB ?? 25) * 1024 * 1024),
		maxRestoreBytes: Math.round(
			(e.MYNETWORK_MAX_RESTORE_MB ?? DEFAULT_MAX_RESTORE_MB) * 1024 * 1024,
		),
		logLevel: overrides.logLevel ?? e.MYNETWORK_LOG_LEVEL ?? "info",
		timeZone,
		trustedProxies,
		trustedProxiesSource:
			configured !== undefined ? "configured" : gateways.length ? "container gateway" : "default",
	};
}
