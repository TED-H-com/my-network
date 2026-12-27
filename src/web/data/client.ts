import type { z } from "zod";
import { ERROR_CODES, type ErrorCode } from "../../shared/errors.ts";
import { resolveInitialLanguage, translate } from "../i18n/index.tsx";

/** A failed API call, carrying the server's error code so screens can react to the cause. */
export class ApiError extends Error {
	readonly code: ErrorCode | "network";
	readonly status: number;
	/** The server's machine-readable context (`reason`, `retryAfterSeconds`, …), when it sent one. */
	readonly details: Readonly<Record<string, unknown>>;

	constructor(
		code: ErrorCode | "network",
		message: string,
		status: number,
		details: Readonly<Record<string, unknown>> = {},
	) {
		super(message);
		this.name = "ApiError";
		this.code = code;
		this.status = status;
		this.details = details;
	}

	/** `details.reason` when the server gave one, such as `wrong_passphrase` or `read_only_token`. */
	get reason(): string | null {
		const reason = this.details.reason;
		return typeof reason === "string" ? reason : null;
	}
}

function isErrorCode(value: unknown): value is ErrorCode {
	return typeof value === "string" && (ERROR_CODES as readonly string[]).includes(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

// This also covers uploads, previews and downloads outside TanStack Query.
export const SESSION_ENDED = "my-network-session-ended";

/** Turns a non-2xx answer into an `ApiError`, reading the server's `{ error }` body when present. */
export function errorFromResponse(status: number, body: unknown, headers?: Headers): ApiError {
	if (status === 401 && typeof window !== "undefined") {
		window.dispatchEvent(new Event(SESSION_ENDED));
	}
	const error = isRecord(body) && isRecord(body.error) ? body.error : undefined;
	// The API sends delay-seconds in both places. HEAD responses have no JSON body.
	const header = headers?.get("Retry-After");
	const seconds = !header
		? NaN
		: /^\d+$/.test(header)
			? Number(header)
			: header.endsWith(" GMT")
				? Math.max(0, (Date.parse(header) - Date.now()) / 1000)
				: NaN;
	const details = isRecord(error?.details) ? error.details : {};
	const code = isErrorCode(error?.code)
		? error.code
		: status === 401
			? "unauthorized"
			: status === 429 && Number.isFinite(seconds)
				? "rate_limited"
				: "internal";
	// LanguageProvider reflects the active language on <html>, even when storage is disabled.
	const language = resolveInitialLanguage(null, globalThis.document?.documentElement.lang);
	let message = typeof error?.message === "string" ? error.message : `HTTP ${status}`;
	if (code === "busy")
		message = translate(
			language,
			details.reason === "google_busy" ? "admin.googleBusy" : "common.databaseBusy",
		);
	if (code === "conflict" && details.reason === "google_delete_in_progress")
		message = translate(language, "people.googleDeleting");
	if (code === "conflict" && details.reason === "google_delete_unconfirmed")
		message = translate(language, "people.googleDeleteUnconfirmed");
	return new ApiError(
		code,
		message,
		status,
		Number.isFinite(seconds) ? { ...details, retryAfterSeconds: seconds } : details,
	);
}

async function send(path: string, init: RequestInit | undefined): Promise<Response> {
	try {
		return await fetch(path, { credentials: "same-origin", ...init });
	} catch (error) {
		throw new ApiError("network", error instanceof Error ? error.message : "Network error", 0);
	}
}

function parseBody(text: string): unknown {
	if (text === "") return null;
	try {
		return JSON.parse(text);
	} catch {
		return null;
	}
}

/**
 * Calls the API and checks the answer against the shared schema, so a screen only ever sees data
 * of the shape the server promised.
 */
export async function request<T>(
	path: string,
	schema: z.ZodType<T>,
	init?: RequestInit,
): Promise<T> {
	const response = await send(path, init);
	const body = parseBody(await response.text());
	if (!response.ok) throw errorFromResponse(response.status, body, response.headers);
	return schema.parse(body);
}

/** For calls that answer `204 No Content` (or a body nobody needs). */
export async function requestNoContent(path: string, init?: RequestInit): Promise<void> {
	const response = await send(path, init);
	const text = await response.text();
	if (!response.ok) throw errorFromResponse(response.status, parseBody(text), response.headers);
}

/** Request options for a JSON body. */
export function jsonBody(method: "POST" | "PUT" | "PATCH" | "DELETE", value: unknown): RequestInit {
	return {
		method,
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(value),
	};
}

export type QueryValue = string | number | boolean | null | undefined | readonly string[];

/**
 * `?a=1&b=x` from an object. `undefined`, `null` and `""` are left out; arrays become one
 * comma-separated value (the server's list parameters read them that way); booleans become 1/0.
 */
export function queryString(params: Readonly<Record<string, QueryValue>>): string {
	const search = new URLSearchParams();
	for (const [key, value] of Object.entries(params)) {
		if (value === undefined || value === null || value === "") continue;
		if (typeof value === "object") {
			if (value.length > 0) search.set(key, value.join(","));
		} else if (typeof value === "boolean") {
			search.set(key, value ? "1" : "0");
		} else {
			search.set(key, String(value));
		}
	}
	const text = search.toString();
	return text === "" ? "" : `?${text}`;
}
