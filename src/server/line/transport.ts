import type { z } from "zod";
import { AppError } from "../../shared/errors.ts";
import { connectionFault, faultError, httpFault, timeoutFault } from "../ai/errors.ts";
import type { AppConfig } from "../config.ts";

// Observed SDK 2.x resources. Confirm these origins on a real client.
const scriptHost = "https://static.line-scdn.net";
const apiHost = "https://api.line.me";
export function liffHosts(ctx: { config: AppConfig }) {
	const script = ctx.config.lineTestOrigin ?? scriptHost;
	const connect =
		ctx.config.lineTestOrigin ??
		[apiHost, "https://liffsdk.line-scdn.net", "https://uts-front.line-apps.com"].join(" ");
	return { script, connect, images: ctx.config.lineTestOrigin ?? `${script} ${connect}` };
}

// The context holds the LINE token cache, which calls this module. So neither imports the
// context type: each names what it reads from the runtime.
export function endpoints(ctx: { config: AppConfig }) {
	const origin = ctx.config.lineTestOrigin;
	return {
		api: origin ?? apiHost,
		data: origin ?? "https://api-data.line.me",
		script: `${origin ?? scriptHost}/liff/edge/2/sdk.js`,
		liff: `${origin ?? "https://liff.line.me"}/`,
	};
}

const scope = { provider: "line", model: "", secrets: [] } as const;
const maxBytes = 64 * 1024;
export function malformed(): never {
	throw new AppError("upstream_failed", "LINE returned an invalid response.", {
		details: { provider: "line", reason: "malformed" },
	});
}

// Limit the decoded stream, even with compression or no Content-Length.
async function boundedBody(response: Response) {
	const reader = response.body?.getReader();
	if (!reader) return malformed();
	const bytes = Buffer.alloc(maxBytes);
	let used = 0;
	for (;;) {
		const { value, done } = await reader.read();
		if (done) return bytes.toString("utf8", 0, used);
		if (used + value.length > maxBytes) {
			await reader.cancel().catch(() => {});
			return malformed();
		}
		bytes.set(value, used);
		used += value.length;
	}
}

export async function lineRequest<T>(
	ctx: { config: AppConfig },
	path: "/oauth2/v3/token" | "/v2/bot/info" | "/oauth2/v2.1/verify",
	init: RequestInit,
	schema: z.ZodType<T>,
	timeoutMs = 10000,
): Promise<T> {
	const signal = AbortSignal.timeout(timeoutMs);
	const context = { timeoutMs, attempts: 1 };
	let text: string;
	try {
		const response = await fetch(endpoints(ctx).api + path, { ...init, redirect: "error", signal });
		if (!response.ok) {
			await response.body?.cancel().catch(() => {});
			throw faultError(
				scope,
				httpFault({
					status: response.status,
					headers: null,
					credentialProblem: path === "/oauth2/v3/token" && response.status === 400,
					code: null,
					requestId: null,
				}),
				context,
			);
		}
		text = await boundedBody(response);
	} catch (error) {
		if (error instanceof AppError) throw error;
		throw faultError(scope, signal.aborted ? timeoutFault() : connectionFault(), context);
	}
	try {
		const parsed = schema.safeParse(JSON.parse(text));
		if (parsed.success) return parsed.data;
	} catch {
		// JSON errors can contain response text. Never propagate them.
	}
	return malformed();
}
