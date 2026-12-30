import { createWriteStream } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { signedInApp } from "../../../test/helpers/http.ts";
import { createTestRuntime, type TestRuntime } from "../../../test/helpers/runtime.ts";
import {
	lineChannel,
	useMockUpstream as mockUpstream,
} from "../../../tools/mock-upstream/testkit.ts";
import { restoreInstallationBackup, writeInstallationBackup } from "../domain/backup.ts";
import { checkLine, deleteLineSettings, saveLineSettings } from "../domain/line.ts";
import { readSetting, writeSetting } from "../domain/settings.ts";
import { startServer } from "../main.ts";

const mock = mockUpstream();
let runtime: TestRuntime;
const defaults = {
	enabled: false,
	channelId: "",
	channelSecretEncrypted: null,
	webhook: { enabled: false, userId: null },
	liff: { enabled: false, loginChannelId: "", liffId: "", userId: null },
	bot: null,
	richMenuId: null,
	unfinishedMenuId: null,
	richMenuTarget: null,
	richMenuLanguage: null,
	richMenuCreatedAt: null,
	version: null,
	installation: null,
};
beforeEach(async () => {
	runtime = await createTestRuntime({ MYNETWORK_TEST_LINE_ORIGIN: mock().url });
});
afterEach(async () => runtime.dispose());
it("stays entirely offline at startup, through settings, jobs, backup, restore and shutdown", async () => {
	const { cookie } = await signedInApp(runtime);
	await runtime.close();
	const server = await startServer(runtime.config, runtime.storage);
	try {
		const { ctx } = server.runtime;
		const response = await fetch(`${server.localUrl}/api/settings`, { headers: { cookie } });
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			line: {
				enabled: false,
				hasSecret: false,
				channelId: "",
				webhook: { enabled: false, linked: false },
				liff: { enabled: false, linked: false },
			},
		});
		const path = join(runtime.dataDir, "off.zip");
		await writeInstallationBackup(ctx, createWriteStream(path));
		await restoreInstallationBackup(ctx, path);
		expect(await readSetting(ctx.db, "line")).toEqual(defaults);
		expect((await fetch(`${server.localUrl}/api/line/webhook`, { method: "POST" })).status).toBe(
			401,
		);
	} finally {
		await server.close();
	}
	expect(mock().control.requests).toEqual([]);
});
it("reads the released v0.1.0 backup with every LINE field at its default", async () => {
	await restoreInstallationBackup(runtime.ctx, resolve("test/fixtures/backups/v0.1.0.zip"));
	expect(await readSetting(runtime.ctx.db, "line")).toEqual(defaults);
	expect(mock().control.requests).toEqual([]);
});
it("preserves local links only with the same installation and decryptable key", async () => {
	const { ctx, dataDir } = runtime;
	const { channelId, channelSecret } = lineChannel(mock());
	const settings = {
		enabled: true,
		channelId,
		channelSecret,
		webhook: { enabled: true },
		liff: { enabled: true, loginChannelId: "456", liffId: "456-ABCdef12" },
		base: null,
	};
	await saveLineSettings(ctx, settings);
	await checkLine(ctx);
	const old = await readSetting(ctx.db, "line");
	const linked = {
		...old,
		webhook: { ...old.webhook, userId: `U${"4".repeat(32)}` },
		liff: { ...old.liff, userId: `U${"5".repeat(32)}` },
		richMenuId: "richmenu-example",
		unfinishedMenuId: `richmenu-${"a".repeat(32)}`,
		richMenuTarget: "liff" as const,
		richMenuLanguage: "zh-TW" as const,
		richMenuCreatedAt: ctx.now().toISOString(),
	};
	await writeSetting(ctx.db, ctx.now().toISOString(), "line", linked);
	const path = join(dataDir, "line.zip");
	await writeInstallationBackup(ctx, createWriteStream(path));
	await deleteLineSettings(ctx, null);
	await restoreInstallationBackup(ctx, path);
	expect(await readSetting(ctx.db, "line")).toEqual(linked);
	const cleared = {
		...defaults,
		version: expect.any(String),
		channelId,
		liff: { ...defaults.liff, loginChannelId: "456", liffId: "456-ABCdef12" },
	};
	const other = await createTestRuntime({
		MYNETWORK_MASTER_KEY: ctx.masterKey.toString("base64"),
		MYNETWORK_TEST_LINE_ORIGIN: mock().url,
	});
	try {
		await deleteLineSettings(other.ctx, null);
		await restoreInstallationBackup(other.ctx, path);
		expect(await readSetting(other.ctx.db, "line")).toEqual(cleared);
	} finally {
		await other.dispose();
	}
	await restoreInstallationBackup({ ...ctx, masterKey: Buffer.alloc(32, 1) }, path);
	expect(await readSetting(ctx.db, "line")).toEqual(cleared);
	// A Settings form opened before that restore saw the connected channel under the archived version.
	await expect(
		saveLineSettings(ctx, { ...settings, channelSecret: null, base: { version: linked.version } }),
	).rejects.toMatchObject({ code: "conflict", details: { reason: "line_changed" } });
	expect(mock().control.requests).toHaveLength(2);
});

it("keeps a local LIFF-only setting but disables an unbound archive", async () => {
	const { ctx, dataDir } = runtime;
	const path = join(dataDir, "liff.zip");
	await saveLineSettings(ctx, {
		enabled: true,
		channelId: "",
		channelSecret: null,
		webhook: { enabled: false },
		liff: { enabled: true, loginChannelId: "123", liffId: "123-abcd1234" },
		base: null,
	});
	const local = await readSetting(ctx.db, "line");
	await writeInstallationBackup(ctx, createWriteStream(path));
	await restoreInstallationBackup(ctx, path);
	expect(await readSetting(ctx.db, "line")).toEqual(local);
	await writeSetting(ctx.db, ctx.now().toISOString(), "line", { ...local, installation: null });
	const another = join(dataDir, "unbound.zip");
	await writeInstallationBackup(ctx, createWriteStream(another));
	await ctx.db.deleteFrom("auth_secret").where("key", "=", "line_installation").execute();
	await restoreInstallationBackup(ctx, another);
	expect(await readSetting(ctx.db, "line")).toMatchObject({
		enabled: false,
		liff: { enabled: false },
	});
	expect(mock().control.requests).toEqual([]);
});
