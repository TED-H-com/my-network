import type { Readable, Writable } from "node:stream";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
	CancelledNotificationSchema,
	type JSONRPCMessage,
	type RequestId,
} from "@modelcontextprotocol/sdk/types.js";
import type { TokenScope } from "../auth/tokens.ts";
import type { AppContext } from "../context.ts";
import { createMcpServer } from "./server.ts";

interface StdioOptions {
	scope?: TokenScope;
	stdin?: Readable;
	stdout?: Writable;
}

// A handler can finish before the SDK writes its reply. Track requests at the transport
// so even requests still waiting for dispatch at EOF get a chance to answer.
class DrainingStdioTransport extends StdioServerTransport {
	private readonly pending = new Set<RequestId>();
	private drained?: () => void;

	override async start() {
		const dispatch = this.onmessage;
		this.onmessage = (message) => {
			if ("method" in message && "id" in message) {
				this.pending.add(message.id);
			} else if ("method" in message && message.method === "notifications/cancelled") {
				// The SDK suppresses replies to cancelled requests.
				const cancelled = CancelledNotificationSchema.safeParse(message);
				const id = cancelled.data?.params.requestId;
				if (id !== undefined) this.pending.delete(id);
			}
			dispatch?.(message);
		};
		await super.start();
	}

	override async send(message: JSONRPCMessage) {
		await super.send(message);
		if (!("method" in message) && message.id !== undefined) {
			this.pending.delete(message.id);
			if (this.pending.size === 0) this.drained?.();
		}
	}

	async drain() {
		if (this.pending.size === 0) return;
		await new Promise<void>((resolve) => {
			const timeout = setTimeout(resolve, 10_000);
			this.drained = () => {
				clearTimeout(timeout);
				resolve();
			};
		});
	}
}

export async function runMcpStdio(
	ctx: AppContext,
	{ scope = "read", stdin = process.stdin, stdout = process.stdout }: StdioOptions = {},
): Promise<void> {
	const server = createMcpServer(ctx, { scope, actor: "mcp:stdio" });
	const transport = new DrainingStdioTransport(stdin, stdout);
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
		if (server.isConnected()) await transport.drain();
	} finally {
		listeners.abort();
		await server.close();
	}
}
