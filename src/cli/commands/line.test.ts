import { expect, it, onTestFinished } from "vitest";
import { cliStorage, runCli } from "../../../test/helpers/cli.ts";
import { createTestRuntime } from "../../../test/helpers/runtime.ts";
import {
	lineChannel,
	useMockUpstream as mockUpstream,
} from "../../../tools/mock-upstream/testkit.ts";
import { saveLineSettings } from "../../server/domain/line.ts";
import { readSetting, writeSetting } from "../../server/domain/settings.ts";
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

it("creates, checks, replaces and removes the owner's menu in text and JSON", async () => {
	const runtime = await createTestRuntime();
	onTestFinished(() => runtime.dispose());
	const { ctx, dataDir } = runtime;
	const { channelId, channelSecret, line } = lineChannel(mock());
	const userId = `U${"7".repeat(32)}`;
	line.state.users.set(userId, {});
	await saveLineSettings(ctx, {
		enabled: true,
		channelId,
		channelSecret,
		base: null,
		webhook: { enabled: true },
		liff: { enabled: true, loginChannelId: "456", liffId: "456-abcDEF12" },
	});
	const saved = await readSetting(ctx.db, "line");
	const env = {
		...cliStorage(dataDir),
		MYNETWORK_TEST_LINE_ORIGIN: mock().url,
		MYNETWORK_PUBLIC_URL: "https://cards.example.org",
	};
	const run = async (...args: string[]) => {
		const result = await runCli(lineCommands, dataDir, ["line", "rich-menu", ...args], env);
		for (const hidden of [channelSecret, userId, "userId"])
			expect(JSON.stringify(result)).not.toContain(hidden);
		return result;
	};
	await runCli(lineCommands, dataDir, ["line", "rich-menu", "create"], env, {
		code: "not_configured",
		message: "Link your LINE account first.",
	});
	const linked = { ...saved, webhook: { enabled: true, userId } };
	await writeSetting(ctx.db, ctx.now().toISOString(), "line", linked);
	await runCli(lineCommands, dataDir, ["line", "rich-menu", "create", "--target", "invalid"], env, {
		code: "commander.invalidArgument",
		message: expect.stringContaining("Allowed choices are browser, liff"),
	});
	const printed = await run("create");
	const first = await readSetting(ctx.db, "line");
	expect(printed.stdout).toEqual([
		`Rich menu: ${first.richMenuId}`,
		`Target: browser  Language: zh-TW  Created: ${first.richMenuCreatedAt}`,
	]);
	const id = line.state.userMenus.get(userId);
	expect((await run("status")).stdout).toContain("Exists: true  Linked: true");
	await writeSetting(ctx.db, ctx.now().toISOString(), "line", linked);
	const created = JSON.parse(
		(await run("create", "--target", "liff", "--replace", "--json")).stdout.join(""),
	);
	expect(created).toMatchObject({
		richMenuTarget: "liff",
		richMenuId: line.state.userMenus.get(userId),
	});
	expect(created.richMenuId).not.toBe(id);
	expect(JSON.parse((await run("status", "--json")).stdout.join(""))).toMatchObject({
		exists: true,
		linked: true,
		richMenuId: created.richMenuId,
	});
	mock().control.enqueue({}, {}, {}, {}, {}, {}, { status: 500 });
	expect((await run("create")).stderr).toEqual([
		`mynetwork: Saved the new menu. Could not delete the previous LINE menu ${created.richMenuId}.`,
	]);
	expect(JSON.parse((await run("remove", "--json")).stdout.join(""))).toMatchObject({
		richMenuId: null,
	});
	expect((await run("remove")).stdout).toEqual(["Rich menu: -"]);
	expect(line.state.userMenus.size).toBe(0);
	mock().control.enqueue({}, {}, {}, { status: 400 }, {}, { status: 503 });
	await runCli(lineCommands, dataDir, ["line", "rich-menu", "create"], env, {
		code: "upstream_failed",
		message: expect.stringMatching(/Unfinished LINE menu: richmenu-[0-9a-f]{32}/),
	});
	const { unfinishedMenuId } = await readSetting(ctx.db, "line");
	expect(unfinishedMenuId).toBeTruthy();
	expect((await run("status")).stdout).toContain(`Unfinished LINE menu: ${unfinishedMenuId}`);
	expect((await runCli(lineCommands, dataDir, ["line", "status"], env)).stdout).toContain(
		`Unfinished LINE menu: ${unfinishedMenuId}`,
	);
	const retry = await run("create");
	const current = await readSetting(ctx.db, "line");
	expect(retry.stdout).toEqual([
		`Rich menu: ${current.richMenuId}`,
		`Target: browser  Language: zh-TW  Created: ${current.richMenuCreatedAt}`,
	]);
	expect(retry.stderr).toEqual([]);
	expect(current.unfinishedMenuId).toBeNull();
	expect(line.state.menus.has(String(unfinishedMenuId))).toBe(false);
	await run("remove");
	expect(line.state.menus.size).toBe(1);
	expect(line.state.menus.has(String(id))).toBe(true);
});
