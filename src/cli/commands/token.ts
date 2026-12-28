import type { Command } from "commander";
import {
	createApiToken,
	listApiTokens,
	revokeApiToken,
	type TokenScope,
} from "../../server/auth/tokens.ts";
import { badRequest, notFound } from "../../shared/errors.ts";
import { isId } from "../../shared/ids.ts";
import { appUrl, dataOption, type Installation, out, scopeOption, withRuntime } from "../common.ts";

export function tokenCommands(program: Command) {
	const token = program.command("token").description("manage API and HTTP MCP tokens");
	token
		.command("create <name>")
		.description("issue a token and print MCP client settings")
		.addOption(dataOption())
		.addOption(scopeOption())
		.action(async (name: string, options: Installation & { scope: TokenScope }) => {
			await withRuntime(options, async (ctx) => {
				const { token, view } = await createApiToken(ctx.db, ctx.now().toISOString(), {
					name,
					scope: options.scope,
				});
				out(
					`Created ${view.name} (${view.scope}, ${view.id}). Save this token now. It will not be shown again.`,
				);
				out("HTTP MCP client settings");
				out(
					JSON.stringify(
						{
							mcpServers: {
								mynetwork: {
									type: "http",
									url: `${appUrl(ctx.config)}/api/mcp`,
									headers: { Authorization: `Bearer ${token}` },
								},
							},
						},
						null,
						2,
					),
				);
				out("Local stdio settings for a client on this host with the same environment");
				out(
					JSON.stringify(
						{
							mcpServers: {
								mynetwork: {
									command: "mynetwork",
									args: ["mcp", "--data-dir", ctx.config.dataDir, "--scope", view.scope],
								},
							},
						},
						null,
						2,
					),
				);
			});
		});
	token
		.command("list")
		.description("list tokens, including revoked ones, without their secrets")
		.addOption(dataOption())
		.action(async (options: Installation) => {
			await withRuntime(options, async (ctx) => {
				const tokens = await listApiTokens(ctx.db);
				out("ID\tName\tScope\tCreated\tLast used\tRevoked");
				for (const t of tokens)
					out(
						[t.id, t.name, t.scope, t.createdAt, t.lastUsedAt ?? "never", t.revokedAt ?? "no"].join(
							"\t",
						),
					);
			});
		});
	token
		.command("revoke <id-or-name>")
		.description("disable a token by ID or unique name")
		.addOption(dataOption())
		.action(async (key: string, options: Installation) => {
			await withRuntime(options, async (ctx) => {
				const tokens = await listApiTokens(ctx.db);
				const byId = isId(key) ? tokens.find((t) => t.id === key) : undefined;
				const named = tokens.filter((t) => t.name === key);
				if (!byId && named.length > 1)
					throw badRequest("Multiple tokens have this name. Use the ID from mynetwork token list.");
				const found = byId ?? named[0];
				if (!found) throw notFound("API token", key);
				const view = await revokeApiToken(ctx.db, ctx.now().toISOString(), found.id);
				out(`Revoked ${view.name} (${view.id}) at ${view.revokedAt}`);
			});
		});
}
