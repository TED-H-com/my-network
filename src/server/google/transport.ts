import { AppError } from "../../shared/errors.ts";
import { connectionFault, httpFault, type UpstreamFault } from "../ai/errors.ts";
import {
	DEFAULT_MAX_RETRIES,
	DEFAULT_RETRY_BASE_DELAY_MS,
	DEFAULT_RETRY_MAX_DELAY_MS,
	DEFAULT_TIMEOUT_MS,
	runWithRetries,
} from "../ai/retry.ts";
import { asArray, asRecord } from "../ai/shape.ts";
import type { AppContext } from "../context.ts";
import { currentGoogleLease } from "./lease.ts";

export function endpoints(ctx: AppContext) {
	const test = ctx.config.googleTestOrigin;
	return {
		authorize: `${test ?? "https://accounts.google.com"}/o/oauth2/v2/auth`,
		token: `${test ?? "https://oauth2.googleapis.com"}/token`,
		revoke: `${test ?? "https://oauth2.googleapis.com"}/revoke`,
		people: `${test ?? "https://people.googleapis.com"}/v1/`,
	};
}

class GoogleFailure extends Error {
	readonly fault: UpstreamFault;
	constructor(response: Response, code: string | null, permanent: boolean) {
		super("Google request failed");
		this.fault = httpFault({
			status: response.status,
			headers: response.headers,
			permanent,
			code,
			requestId: null,
		});
	}
}

export function malformed(): never {
	throw new AppError("upstream_failed", "Google returned an incomplete response", {
		details: { reason: "malformed" },
	});
}

// Google omits empty lists. Never turn a malformed list into a deletion.
export function responseRows(value: unknown): readonly Record<string, unknown>[] {
	if (value === undefined) return [];
	if (!Array.isArray(value) || value.some((row) => !asRecord(row))) malformed();
	return value;
}

/** deleteContact answers with an empty message: no body, or an empty JSON object in any layout. */
function emptyMessage(text: string) {
	if (!text.trim()) return true;
	try {
		const value = asRecord(JSON.parse(text));
		return value !== null && Object.keys(value).length === 0;
	} catch {
		return false;
	}
}

function errorCode(error: unknown) {
	if (error === "invalid_grant") return error;
	const detail = asRecord(error);
	if (detail?.status === "NOT_FOUND") return "NOT_FOUND";
	if (asArray(detail?.details).some((info) => asRecord(info)?.reason === "EXPIRED_SYNC_TOKEN"))
		return "EXPIRED_SYNC_TOKEN";
	const reasons = asArray(detail?.errors);
	return detail?.status === "FAILED_PRECONDITION" ||
		reasons.some((e) => asRecord(e)?.reason === "failedPrecondition")
		? "failedPrecondition"
		: null;
}

export interface CreateDispatch {
	dispatched: boolean;
}

export async function googleRequest(
	url: string,
	init: RequestInit,
	secrets: string[],
	callerSignal?: AbortSignal,
	create?: CreateDispatch,
) {
	const lease = currentGoogleLease();
	const read = (init.method ?? "GET") === "GET";
	// A request already sent must return its mutation result for local bookkeeping.
	// Shutdown can prevent dispatch but must not abort a create already in flight.
	let cancel = create ? undefined : callerSignal;
	if (read && lease)
		cancel = callerSignal ? AbortSignal.any([callerSignal, lease.signal]) : lease.signal;
	return runWithRetries({
		scope: { provider: "google", model: "", secrets },
		policy: {
			maxRetries: DEFAULT_MAX_RETRIES,
			timeoutMs: DEFAULT_TIMEOUT_MS,
			baseDelayMs: DEFAULT_RETRY_BASE_DELAY_MS,
			maxDelayMs: DEFAULT_RETRY_MAX_DELAY_MS,
			random: Math.random,
		},
		callerSignal: cancel,
		classify: (e) =>
			e instanceof GoogleFailure
				? e.fault
				: e instanceof TypeError && !create
					? connectionFault()
					: null,
		async run({ signal }) {
			// Retry attempts and requests after a token refresh each need their own check.
			if (lease && !read) await lease.beforeMutation();
			lease?.check();
			const options: RequestInit = { ...init, redirect: "error", signal };
			if (create) {
				callerSignal?.throwIfAborted();
				signal.throwIfAborted();
				create.dispatched = true;
			}
			const response = await fetch(url, options);
			// Only 429 can lead to another create attempt, and it created nothing.
			if (create && response.status === 429) create.dispatched = false;
			if (init.method === "DELETE" && response.ok) {
				if (emptyMessage(await response.text())) return {};
				malformed();
			}
			const body = asRecord(await response.json().catch(() => null));
			if (!response.ok) {
				// Neither the service's message nor an arbitrary error code is safe to echo.
				const code = errorCode(body?.error);
				throw new GoogleFailure(response, code, !!create && response.status !== 429);
			}
			return body ?? malformed();
		},
	});
}
