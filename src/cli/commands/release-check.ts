import type { Command } from "commander";
import { checkRelease } from "../../server/release-check.ts";
import type { ReleaseCheck } from "../../shared/api.ts";
import { localDate } from "../../shared/ids.ts";
import { config, dataOption, type Installation, out } from "../common.ts";

export function releaseMessage(check: ReleaseCheck, timeZone: string) {
	const { current } = check;
	switch (check.result) {
		case "newer": {
			const { tag, publishedAt, url } = check.latest;
			const date = localDate(timeZone, new Date(publishedAt));
			return `This server runs ${current}. A newer version, ${tag}, was released on ${date}: ${url}`;
		}
		case "same":
			return `The latest release is ${check.latest.tag}, the same version number as this server.`;
		case "ahead":
			return `This server’s version, ${current}, is newer than the latest release, ${check.latest.tag}.`;
		case "none":
			return "No release has been published on GitHub yet.";
		case "unknown":
			return `This server’s version number, ${current}, cannot be compared.`;
	}
}

export function releaseCheckCommand(program: Command) {
	program
		.command("release-check")
		.description(
			"Check api.github.com for a newer version. GitHub sees the server IP. The request includes no contacts, settings or installed version. · 向 GitHub 檢查新版本。GitHub 會看到伺服器 IP，請求不含聯絡人、設定或目前版本。",
		)
		.addOption(dataOption())
		.action(async (options: Installation) => {
			const settings = config(options);
			out(releaseMessage(await checkRelease(settings), settings.timeZone));
		});
}
