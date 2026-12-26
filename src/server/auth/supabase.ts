import { timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { AppError } from "../../shared/errors.ts";
import type { SupabaseConfig } from "../config.ts";

export interface SupabaseAuthDeps {
	fetch?: typeof fetch;
	/** Default 10 s. */
	timeoutMs?: number;
}

const tokenResponseSchema = z.object({
	access_token: z.string().min(1),
	user: z.object({ email: z.string() }),
});

function sameText(a: string, b: string): boolean {
	const left = Buffer.from(a, "utf8");
	const right = Buffer.from(b, "utf8");
	return left.byteLength === right.byteLength && timingSafeEqual(left, right);
}

/**
 * Checks an email and password against Supabase Auth and returns true only when they belong to the
 * one account named in `MYNETWORK_SUPABASE_OWNER_EMAIL`. The Supabase session this opens is closed
 * again at once: the app keeps its own session, and no Supabase token is stored.
 *
 * Another address is refused without asking Supabase, so this endpoint cannot be used to test
 * passwords of other accounts in the project.
 */
export async function verifySupabaseOwner(
	supabase: SupabaseConfig,
	email: string,
	password: string,
	deps: SupabaseAuthDeps = {},
): Promise<boolean> {
	const owner = supabase.ownerEmail;
	if (owner === null) {
		throw new AppError("not_configured", "MYNETWORK_SUPABASE_OWNER_EMAIL is not set");
	}
	if (!sameText(email.trim().toLowerCase(), owner) || password === "") return false;

	const doFetch = deps.fetch ?? fetch;
	const timeoutMs = deps.timeoutMs ?? 10_000;
	const headers = { apikey: supabase.serviceKey, "Content-Type": "application/json" };
	let response: Response;
	try {
		response = await doFetch(`${supabase.url}/auth/v1/token?grant_type=password`, {
			method: "POST",
			headers,
			body: JSON.stringify({ email: owner, password }),
			signal: AbortSignal.timeout(timeoutMs),
		});
	} catch (error) {
		const timedOut = error instanceof Error && error.name === "TimeoutError";
		throw new AppError(
			timedOut ? "upstream_timeout" : "upstream_failed",
			timedOut ? "Supabase Auth did not answer in time" : "Supabase Auth cannot be reached",
			{ cause: error },
		);
	}

	if (response.status === 429) {
		throw new AppError("rate_limited", "Supabase Auth is refusing sign-ins for the moment");
	}
	// Wrong password, unknown user, unconfirmed address: all are "no".
	if (response.status === 400 || response.status === 401 || response.status === 403) return false;
	if (!response.ok) {
		throw new AppError("upstream_failed", `Supabase Auth answered ${response.status}`, {
			details: { status: response.status },
		});
	}

	let body: unknown;
	try {
		body = await response.json();
	} catch (error) {
		throw new AppError("upstream_failed", "Supabase Auth sent an answer that is not JSON", {
			cause: error,
		});
	}
	const parsed = tokenResponseSchema.safeParse(body);
	if (!parsed.success) {
		throw new AppError("upstream_failed", "Supabase Auth sent an answer in an unknown shape", {
			cause: parsed.error,
		});
	}
	const accepted = sameText(parsed.data.user.email.toLowerCase(), owner);

	// Close the Supabase session we just opened. Failing to is harmless: its token was never kept.
	try {
		await doFetch(`${supabase.url}/auth/v1/logout?scope=local`, {
			method: "POST",
			headers: { ...headers, Authorization: `Bearer ${parsed.data.access_token}` },
			signal: AbortSignal.timeout(timeoutMs),
		});
	} catch {
		// See above.
	}
	return accepted;
}
