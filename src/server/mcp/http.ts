import type { Hono } from "hono";
import type { AppContext } from "../context.ts";
import type { AppEnv } from "../http/auth.ts";

export function registerMcpRoutes(app: Hono<AppEnv>, ctx: AppContext): void {
	app.post("/api/mcp", async (c) => {
		const request = c.req.raw;
		const { signal } = request;
		const [{ createMcpServer }, { WebStandardStreamableHTTPServerTransport }] = await Promise.all([
			import("./server.ts"),
			import("@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js"),
		]);
		if (signal.aborted) return new Response(null, { status: 499 });
		const server = createMcpServer(ctx, c.get("principal"));
		const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
		// Closing the SDK server aborts tool signals, but doesn't settle a pending JSON response.
		const cleanup = new AbortController();
		const aborted = new Promise<Response>((resolve) => {
			signal.addEventListener("abort", () => resolve(new Response(null, { status: 499 })), {
				once: true,
				signal: cleanup.signal,
			});
		});
		try {
			await server.connect(transport);
			if (signal.aborted) return await aborted;
			return await Promise.race([transport.handleRequest(request), aborted]);
		} finally {
			cleanup.abort();
			await server.close();
		}
	});

	app.on(["GET", "DELETE"], "/api/mcp", (c) => {
		c.header("Allow", "POST");
		return c.json(
			{
				jsonrpc: "2.0",
				id: null,
				error: { code: -32000, message: "Stateless MCP accepts POST only." },
			},
			405,
		);
	});
}
