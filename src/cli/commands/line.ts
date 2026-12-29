import { type Command, Option } from "commander";
import { checkLine, lineStatus } from "../../server/domain/line.ts";
import { checkRichMenu, createRichMenu, removeRichMenu } from "../../server/line/richmenu.ts";
import { menuTarget, type RichMenuInput } from "../../shared/line.ts";
import { dataOption, type Installation, out, warn, withRuntime } from "../common.ts";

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
						if (result.unfinishedMenuId) out(`Unfinished LINE menu: ${result.unfinishedMenuId}`);
						if (result.urlReason) out(`URLs unavailable: ${result.urlReason}`);
					}
					if (result.bot) out(`Bot: ${result.bot.displayName} (${result.bot.basicId})`);
					out(`Webhook URL: ${result.webhookUrl ?? "-"}`);
					out(`LIFF endpoint URL: ${result.liffEndpointUrl ?? "-"}`);
				}),
			);
	}
	const menu = line.command("rich-menu").description("Owner’s LINE menu · 擁有者的 LINE 圖文選單");
	for (const [command, description] of [
		["status", "Check the menu and owner link with LINE · 向 LINE 查詢選單與連結狀態"],
		["create", "Create and link a menu · 建立並連結選單"],
		["remove", "Remove the saved menu from LINE · 從 LINE 移除已儲存的選單"],
	] as const) {
		const action = menu
			.command(command)
			.description(description)
			.addOption(dataOption())
			.option("--json", "print result as JSON");
		if (command === "create")
			action
				.addOption(
					new Option("--target <target>", "where the buttons open (default: browser)").choices(
						menuTarget.options,
					),
				)
				.option("--replace", "replace an existing personal menu from another tool");
		action.action((options: Installation & RichMenuInput & { json?: boolean }) =>
			withRuntime(options, async (ctx) => {
				const result =
					command === "status"
						? await checkRichMenu(ctx)
						: command === "create"
							? await createRichMenu(ctx, options)
							: await removeRichMenu(ctx);
				if (options.json) return out(JSON.stringify(result));
				out(`Rich menu: ${result.richMenuId ?? "-"}`);
				if (result.unfinishedMenuId) out(`Unfinished LINE menu: ${result.unfinishedMenuId}`);
				if (result.richMenuId)
					out(
						`Target: ${result.richMenuTarget}  Language: ${result.richMenuLanguage}  Created: ${result.richMenuCreatedAt}`,
					);
				if ("exists" in result && "linked" in result)
					out(`Exists: ${result.exists}  Linked: ${result.linked}`);
				if ("cleanupFailedId" in result && result.cleanupFailedId)
					warn(
						`Saved the new menu. Could not delete the previous LINE menu ${result.cleanupFailedId}.`,
					);
			}),
		);
	}
}
