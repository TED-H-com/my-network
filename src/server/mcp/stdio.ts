import type { Readable, Writable } from "node:stream";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { TokenScope } from "../auth/tokens.ts";
import type { AppContext } from "../context.ts";
import { createMcpServer } from "./server.ts";

interface StdioOptions {
	scope?: TokenScope;
	stdin?: Readable;
	stdout?: Writable;
}

export async function runMcpStdio(
	ctx: AppContext,
	{ scope = "read", stdin = process.stdin, stdout = process.stdout }: StdioOptions = {},
): Promise<void> {
	const server = createMcpServer(ctx, { scope, actor: "mcp:stdio" });
	const transport = new StdioServerTransport(stdin, stdout);
	// The SDK listens for data and errors, but does not close itself at EOF.
	const listeners = new AbortController();
	const closed = new Promise<void>((resolve, reject) => {
		server.server.onclose = resolve;
		stdin.once("end", resolve);
		stdin.once("close", resolve);
		stdin.once("error", reject);
		listeners.signal.addEventListener("abort", () => {
			stdin.off("end", resolve);
			stdin.off("close", resolve);
			stdin.off("error", reject);
		});
	});
	try {
		await server.connect(transport);
		if (!stdin.readableEnded && !stdin.closed) await closed;
	} finally {
		listeners.abort();
		await server.close();
	}
}
