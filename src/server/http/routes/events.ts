import type { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { serverEventSchema } from "../../../shared/api.ts";
import type { AppContext } from "../../context.ts";
import type { AppEnv } from "../auth.ts";

export function registerEventsRoutes(app: Hono<AppEnv>, ctx: AppContext): void {
	app.get("/api/events", (c) => {
		// Hono also dispatches HEAD to this handler, with no reader to cancel the response.
		if (c.req.method === "HEAD") return c.body(null, 200, { "Content-Type": "text/event-stream" });
		c.header("X-Accel-Buffering", "no");
		return streamSSE(c, async (stream) => {
			const { signal } = c.req.raw;
			const abort = () => stream.abort();
			const closed = new Promise<void>((resolve) => stream.onAbort(resolve));
			const unsubscribe = ctx.events.subscribe((event) => {
				const data = JSON.stringify(serverEventSchema.parse(event));
				void stream.writeSSE({ event: event.type, data }).catch(abort);
			});
			const heartbeat = setInterval(() => {
				void stream.write(": heartbeat\n\n");
			}, 25_000);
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
