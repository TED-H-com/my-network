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
const jsonLimit = 64 * 1024;
export function malformed(): never {
	throw new AppError("upstream_failed", "LINE returned an invalid response.", {
		details: { provider: "line", reason: "malformed" },
	});
}

// Limit the decoded stream, even with compression or no Content-Length.
async function boundedBody(response: Response, limit: number, picture: boolean) {
	const reader = response.body?.getReader();
	if (!reader) return Buffer.alloc(0);
	const chunks: Uint8Array[] = [];
	let used = 0;
	for (;;) {
		const { value, done } = await reader.read();
		if (done) return Buffer.concat(chunks, used);
		if (used + value.length > limit) {
			await reader.cancel().catch(() => {});
			if (picture) throw new AppError("payload_too_large", "LINE picture is too large");
			return malformed();
		}
		chunks.push(value);
		used += value.length;
	}
}

async function request(
	url: string,
	init: RequestInit,
	timeoutMs: number,
	limit: number,
	kind: "token" | "json" | "picture",
) {
	const signal = AbortSignal.timeout(timeoutMs);
	const context = { timeoutMs, attempts: 1 };

	try {
		const response = await fetch(url, { ...init, redirect: "error", signal });
		if (!response.ok) {
			await response.body?.cancel().catch(() => {});
			throw faultError(
				scope,
				httpFault({
					status: response.status,
					headers: null,
					credentialProblem: kind === "token" && response.status === 400,
					code: null,
					requestId: null,
				}),
				context,
			);
		}
		return await boundedBody(response, limit, kind === "picture");
	} catch (error) {
		if (error instanceof AppError) throw error;
		throw faultError(scope, signal.aborted ? timeoutFault() : connectionFault(), context);
	}
}

// LINE may name any media type for message content. The caller decides from the bytes.
export function lineContent(
	ctx: { config: AppConfig },
	messageId: string,
	token: string,
	timeoutMs = 10000,
) {
	return request(
		`${endpoints(ctx).data}/v2/bot/message/${encodeURIComponent(messageId)}/content`,
		{ headers: { Authorization: `Bearer ${token}` } },
		timeoutMs,
		ctx.config.maxUploadBytes,
		"picture",
	);
}

export type MenuPath =
	"/v2/bot/richmenu" | `/v2/bot/richmenu/${string}` | `/v2/bot/user/${string}/richmenu${string}`;

export async function lineRequest<T>(
	ctx: { config: AppConfig },
	path:
		| "/oauth2/v3/token"
		| "/oauth2/v2.1/verify"
		| "/v2/bot/info"
		| "/v2/bot/message/reply"
		| MenuPath,
	init: RequestInit,
	schema: z.ZodType<T>,
	timeoutMs = 10000,
): Promise<T> {
	// Of the supported paths, only the PNG upload ends in /content.
	const host = path.endsWith("/content") ? "data" : "api";
	const text = (
		await request(
			endpoints(ctx)[host] + path,
			init,
			timeoutMs,
			jsonLimit,
			path === "/oauth2/v3/token" ? "token" : "json",
		)
	).toString("utf8");
	try {
		const parsed = schema.safeParse(text === "" ? undefined : JSON.parse(text));
		if (parsed.success) return parsed.data;
	} catch {
		// JSON errors can contain response text. Never propagate them.
	}
	return malformed();
}
