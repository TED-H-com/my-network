import type { Command } from "commander";
import { checkLine, lineStatus } from "../../server/domain/line.ts";
import { dataOption, type Installation, out, withRuntime } from "../common.ts";

export function lineCommands(program: Command) {
	const line = program.command("line").description("LINE connection · LINE 連線");
	for (const command of ["status", "check"] as const) {
		line
			.command(command)
			.description(
				command === "status"
					? "Show local LINE settings · 顯示本機 LINE 設定"
					: "Check the saved LINE channel · 測試已儲存的 LINE 頻道",
			)
			.addOption(dataOption())
			.option("--json", "print result as JSON")
			.action((options: Installation & { json?: boolean }) =>
				withRuntime(options, async (ctx) => {
					const result = command === "check" ? await checkLine(ctx) : await lineStatus(ctx);
					if (options.json) return out(JSON.stringify(result));
					if ("enabled" in result) {
						const { enabled, channelId, hasSecret, webhook, liff, richMenuId } = result;
						out(
							`LINE: ${enabled ? "on" : "off"}  Channel: ${channelId || "-"}  Secret stored: ${hasSecret}`,
						);
						out(`Webhook: ${webhook.enabled ? "on" : "off"}  Linked: ${webhook.linked}`);
						out(
							`LIFF: ${liff.enabled ? "on" : "off"}  Login channel: ${liff.loginChannelId || "-"}  LIFF ID: ${liff.liffId || "-"}  Linked: ${liff.linked}`,
						);
						out(`Rich menu: ${richMenuId ?? "-"}`);
						if (result.urlReason) out(`URLs unavailable: ${result.urlReason}`);
					}
					if (result.bot) out(`Bot: ${result.bot.displayName} (${result.bot.basicId})`);
					out(`Webhook URL: ${result.webhookUrl ?? "-"}`);
					out(`LIFF endpoint URL: ${result.liffEndpointUrl ?? "-"}`);
				}),
			);
	}
}
