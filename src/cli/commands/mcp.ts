import type { Command } from "commander";
import type { TokenScope } from "../../server/auth/tokens.ts";
import { dataOption, type Installation, scopeOption, withRuntime } from "../common.ts";

export function mcpCommand(program: Command) {
	program
		.command("mcp")
		.description("serve MCP over stdin and stdout for a local client")
		.addOption(dataOption())
		.addOption(scopeOption())
		.action(async (options: Installation & { scope: TokenScope }) => {
			const { runMcpStdio } = await import("../../server/mcp/stdio.ts");
			await withRuntime(options, (ctx) => runMcpStdio(ctx, { scope: options.scope }));
		});
}
