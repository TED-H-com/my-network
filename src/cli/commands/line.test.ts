import { expect, it, onTestFinished } from "vitest";
import { cliStorage, runCli } from "../../../test/helpers/cli.ts";
import { createTestRuntime } from "../../../test/helpers/runtime.ts";
import {
	lineChannel,
	useMockUpstream as mockUpstream,
} from "../../../tools/mock-upstream/testkit.ts";
import { saveLineSettings } from "../../server/domain/line.ts";
import { readSetting } from "../../server/domain/settings.ts";
import { lineCommands } from "./line.ts";

const mock = mockUpstream();
it("prints local settings and checks the saved channel in text and JSON without credentials or user IDs", async () => {
	const runtime = await createTestRuntime();
	onTestFinished(() => runtime.dispose());
	const { ctx, dataDir } = runtime;
	const { channelId, channelSecret, line } = lineChannel(mock());
	const env = { ...cliStorage(dataDir), MYNETWORK_TEST_LINE_ORIGIN: mock().url };
	const run = async (...args: string[]) => {
		const result = await runCli(lineCommands, dataDir, ["line", ...args], env);
		for (const secret of [channelSecret, line.state.bot.userId, "userId", "channelSecretEncrypted"])
			expect(JSON.stringify(result)).not.toContain(secret);
		return result.stdout;
	};
	expect(await run("status")).toContain("URLs unavailable: public_url_unset");
	await saveLineSettings(ctx, {
		enabled: true,
		channelId,
		channelSecret,
		base: null,
		webhook: { enabled: true },
		liff: { enabled: false, loginChannelId: "456", liffId: "456-abcDEF12" },
	});
	Object.assign(env, { MYNETWORK_PUBLIC_URL: "https://cards.example.org/" });
	expect(await run("status")).toEqual([
		`LINE: on  Channel: ${channelId}  Secret stored: true`,
		"Webhook: on  Linked: false",
		"LIFF: off  Login channel: 456  LIFF ID: 456-abcDEF12  Linked: false",
		"Rich menu: -",
		"Webhook URL: https://cards.example.org/api/line/webhook",
		"LIFF endpoint URL: https://cards.example.org/line",
	]);
	expect(JSON.parse((await run("status", "--json")).join(""))).toMatchObject({
		enabled: true,
		channelId,
		hasSecret: true,
	});
	expect(mock().control.requests).toEqual([]);
	expect(await run("check")).toContain("Bot: Example Cards (@example)");
	expect(JSON.parse((await run("check", "--json")).join(""))).toMatchObject({
		ok: true,
		bot: { basicId: "@example" },
	});
	expect((await readSetting(ctx.db, "line")).bot?.userId).toBe(line.state.bot.userId);
	expect(await run("status")).toContain("Bot: Example Cards (@example)");
	expect(mock().control.requests).toHaveLength(4);
	line.state.channels.clear();
	const failure = await runCli(lineCommands, dataDir, ["line", "check"], env, {
		code: "upstream_failed",
		message: "LINE rejected authorization (HTTP 400).",
	});
	expect(JSON.stringify(failure)).not.toContain(channelSecret);
});
