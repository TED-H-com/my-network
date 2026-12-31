import { execFile } from "node:child_process";
import { readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { releaseMessage } from "../../src/cli/commands/release-check.ts";
import { appVersion } from "../../src/server/version.ts";
import { useMockUpstream as mockUpstream } from "../../tools/mock-upstream/testkit.ts";
import { cliDir, cliEnv } from "../helpers/cli.ts";

const mock = mockUpstream();
function run(cwd: string) {
	return promisify(execFile)(process.execPath, [resolve("src/cli/main.ts"), "release-check"], {
		cwd,
		env: cliEnv({ MYNETWORK_TEST_RELEASES_ORIGIN: mock().url, MYNETWORK_TIME_ZONE: "Asia/Taipei" }),
	});
}

it("exits zero with one local-date line without a server or database", async () => {
	const dir = await cliDir();
	mock().control.releases = { tag: "v999999.0.0" };
	expect(await run(dir)).toEqual({
		stdout: `This server runs ${appVersion()}. A newer version, v999999.0.0, was released on 2027-01-05: https://github.com/TED-H-com/my-network/releases/tag/v999999.0.0\n`,
		stderr: "",
	});
	expect(mock().control.requests).toHaveLength(1);
	expect(await readdir(dir)).toEqual([]);
});

it("exits one with only the error on stderr", async () => {
	mock().control.releases = { status: 500 };
	await expect(run(await cliDir())).rejects.toMatchObject({
		code: 1,
		stdout: "",
		stderr: "mynetwork: GitHub's answer could not be read.\n",
	});
	expect(mock().control.requests).toHaveLength(1);
});

it("describes all other outcomes without a link", () => {
	const base = { current: "1.0.0", checkedAt: "2027-01-01T00:00:00Z" };
	const latest = {
		tag: "v1.0.0",
		version: "1.0.0",
		publishedAt: base.checkedAt,
		url: "https://example.org",
	};
	expect(releaseMessage({ ...base, result: "same", latest }, "UTC")).toBe(
		"The latest release is v1.0.0, the same version number as this server.",
	);
	expect(releaseMessage({ ...base, current: "2.0.0", result: "ahead", latest }, "UTC")).toBe(
		"This server’s version, 2.0.0, is newer than the latest release, v1.0.0.",
	);
	expect(releaseMessage({ ...base, result: "none" }, "UTC")).toBe(
		"No release has been published on GitHub yet.",
	);
	expect(releaseMessage({ ...base, current: "dev", result: "unknown" }, "UTC")).toBe(
		"This server’s version number, dev, cannot be compared.",
	);
});
