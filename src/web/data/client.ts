import { z } from "zod";
import { ERROR_CODES, type ErrorCode } from "../../shared/errors.ts";

type ApiErrorCode = ErrorCode | "network" | "unexpected_reply";

/** A failed API call, carrying the server's error code so screens can react to the cause. */
export class ApiError extends Error {
	readonly code: ApiErrorCode;
	readonly status: number;
	/** The server's machine-readable context (`reason`, `retryAfterSeconds`, …), when it sent one. */
	readonly details: Readonly<Record<string, unknown>>;

	constructor(
		code: ApiErrorCode,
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

export function isErrorCode(value: unknown): value is ErrorCode {
	return typeof value === "string" && (ERROR_CODES as readonly string[]).includes(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

// This also covers uploads, previews and downloads outside TanStack Query.
export const SESSION_EXPIRED = "my-network-session-expired";
export const SESSION_ENDED = "my-network-session-ended";

// The cookie is shared. A tab opened after a sign-in must start on the same generation,
// even if it missed every broadcast. No owner or cookie data goes into storage.
const generationKey = "my-network.session-generation";

function storedGeneration(): number {
	if (typeof window === "undefined") return 0;
	try {
		const value = Number(window.localStorage.getItem(generationKey));
		return Number.isSafeInteger(value) && value > 0 ? value : 0;
	} catch {
		return 0;
	}
}

let appliedGeneration = storedGeneration();

export function sessionGeneration(): number {
	return Math.max(appliedGeneration, storedGeneration());
}

export function advanceSession(): number {
	appliedGeneration = Math.max(Date.now(), sessionGeneration() + 1);
	try {
		window.localStorage.setItem(generationKey, String(appliedGeneration));
	} catch {
		// With storage disabled, keep ordering local transitions and incoming broadcasts.
	}
	return appliedGeneration;
}

// Compare against transitions already applied in this tab. The sender has already
// written the new generation to storage by the time its message arrives.
export function acceptSessionEnd(
	message: unknown,
): typeof SESSION_ENDED | typeof SESSION_EXPIRED | null {
	if (!isRecord(message)) return null;
	const { type, generation } = message;
	if (type !== SESSION_ENDED && type !== SESSION_EXPIRED) return null;
	if (
		typeof generation !== "number" ||
		!Number.isSafeInteger(generation) ||
		generation <= appliedGeneration
	)
		return null;
	appliedGeneration = generation;
	return type;
}

/** Turns a non-2xx answer into an `ApiError`, reading the server's `{ error }` body when present. */
export function errorFromResponse(
	status: number,
	body: unknown,
	headers?: Headers,
	generation?: number,
): ApiError {
	if (status === 401 && generation === sessionGeneration() && typeof window !== "undefined") {
		window.dispatchEvent(new Event(SESSION_EXPIRED));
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
	// Keep diagnostics separate from the explanation rendered in the current language.
	const message = typeof error?.message === "string" ? error.message : `HTTP ${status}`;
	return new ApiError(
		code,
		message,
		status,
		Number.isFinite(seconds) ? { ...details, retryAfterSeconds: seconds } : details,
	);
}

function isTimeout(reason: unknown) {
	return reason instanceof DOMException && reason.name === "TimeoutError";
}

/** Check the generation after reading the error body, which can itself arrive late. */
export async function requestResponse(path: string, init?: RequestInit): Promise<Response> {
	const generation = sessionGeneration();
	let response: Response;
	try {
		response = await fetch(path, { credentials: "same-origin", ...init });
	} catch (error) {
		// A cancelled request stays a cancellation. A timeout (AbortSignal.timeout, used by the
		// upload queue) is a network failure the caller retries.
		if (init?.signal?.aborted && !isTimeout(init.signal.reason)) throw error;
		throw new ApiError("network", error instanceof Error ? error.message : "Network error", 0);
	}
	if (!response.ok) {
		const body = await response.json().catch(() => null);
		throw errorFromResponse(response.status, body, response.headers, generation);
	}
	return response;
}

/** Keep reply diagnostics out of the error passed to the screen. */
export function parseReply<T>(status: number, parse: () => T): T {
	try {
		return parse();
	} catch (error) {
		// biome-ignore lint/suspicious/noConsole: developers need the schema diagnostics, owners see a localized explanation.
		console.error("Unexpected API reply", error);
		throw new ApiError("unexpected_reply", "Unexpected API reply", status);
	}
}

export function cardOverflow(response: Response): string[] {
	const header = response.headers.get("X-Card-Overflow");
	if (!header) return [];
	return parseReply(response.status, () =>
		z.array(z.string()).parse(JSON.parse(decodeURIComponent(header))),
	);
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
	const response = await requestResponse(path, init);
	const text = await response.text();
	return parseReply(response.status, () => schema.parse(JSON.parse(text)));
}

/** For calls that answer `204 No Content` (or a body nobody needs). */
export async function requestNoContent(path: string, init?: RequestInit): Promise<void> {
	const response = await requestResponse(path, init);
	await response.text();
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
