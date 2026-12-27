import type { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { type ServerEvent, serverEventSchema } from "../../../shared/api.ts";
import type { AppContext } from "../../context.ts";
import { type AppEnv, rejectCrossSite, resolvePrincipal } from "../auth.ts";

export function registerEventsRoutes(
	app: Hono<AppEnv>,
	ctx: AppContext,
	heartbeatMs = 25_000,
): void {
	app.get("/api/events", rejectCrossSite, (c) => {
		// Hono also dispatches HEAD to this handler, with no reader to cancel the response.
		if (c.req.method === "HEAD") return c.body(null, 200, { "Content-Type": "text/event-stream" });
		c.header("X-Accel-Buffering", "no");
		return streamSSE(c, async (stream) => {
			const { signal } = c.req.raw;
			const original = c.get("principal");
			const abort = () => stream.abort();
			const closed = new Promise<void>((resolve) => stream.onAbort(resolve));
			let validUntil = 0;
			let checking: Promise<boolean> | undefined;

			// A burst of events shares one lookup. Heartbeats also check quiet connections.
			function authorized(heartbeat: boolean): Promise<boolean> {
				if (checking) return checking;
				const now = ctx.now().getTime();
				if (!heartbeat && now < validUntil) return Promise.resolve(true);
				checking = resolvePrincipal(c, ctx).then((current) => {
					const valid =
						original.kind === "session"
							? current?.kind === "session" && current.sessionId === original.sessionId
							: current?.kind === "token" && current.tokenId === original.tokenId;
					if (valid) validUntil = now + 5_000;
					checking = undefined;
					return valid;
				});
				return checking;
			}

			async function send(event?: ServerEvent): Promise<void> {
				if (!(await authorized(event === undefined))) return abort();
				if (stream.aborted) return;
				if (event === undefined) {
					await stream.write(": heartbeat\n\n");
				} else {
					const data = JSON.stringify(serverEventSchema.parse(event));
					await stream.writeSSE({ event: event.type, data });
				}
			}
			const unsubscribe = ctx.events.subscribe((event) => void send(event).catch(abort));
			const heartbeat = setInterval(() => void send().catch(abort), heartbeatMs);
			signal.addEventListener("abort", abort, { once: true });
			if (signal.aborted) abort();
			try {
				await closed;
			} finally {
				clearInterval(heartbeat);
				unsubscribe();
				signal.removeEventListener("abort", abort);
			}
		});
	});
}
