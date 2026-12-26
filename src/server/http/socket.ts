import type { IncomingMessage } from "node:http";
import type { Context } from "hono";

/**
 * The server drops a connection that stays silent for two minutes (see `startServer`). A restore
 * or an import answers only when all its work is done, which can take longer than that with a
 * large archive, so these routes lift the limit for their own connection once the owner is
 * known. Requests that do not come through the Node server (tests calling `app.request`) have no
 * socket and are left alone.
 */
export function allowSilentWork(c: Context): void {
	const incoming = (c.env as { incoming?: IncomingMessage } | undefined)?.incoming;
	incoming?.socket?.setTimeout(0);
}
