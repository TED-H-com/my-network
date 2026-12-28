import { copyFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { cliDir, cliProvider, runCli } from "../../../test/helpers/cli.ts";
import { renderTestCard } from "../../../test/helpers/images.ts";
import { useMockUpstream as mockUpstream } from "../../../tools/mock-upstream/testkit.ts";
import { evalCommand } from "./eval.ts";

const mock = mockUpstream();
it("prints the default-concurrency text report before rejecting with the first failed reading", async () => {
	const dir = await cliDir();
	const folder = await cliDir();
	await copyFile("test/fixtures/eval/demo.expected.json", join(folder, "demo.expected.json"));
	await writeFile(join(folder, "demo.jpg"), await renderTestCard());
	mock().control.enqueue({ status: 401 });
	const failure =
		"upstream_failed/auth: The OpenAI-compatible server rejected the API key (HTTP 401).";
	const { stdout, stderr } = await runCli(
		evalCommand,
		dir,
		["eval", folder, "--per-case"],
		cliProvider(mock().url),
		{ code: "upstream_failed", message: `1 card readings failed. ${failure}` },
	);
	expect(stdout).toContain("Cases  1 total, 0 read, 1 failed, 0 perfect");
	expect(stdout.at(-1)?.replace(/\d+ ms/, "…")).toBe(`demo  …  ${failure}`);
	expect(stderr).toContain(
		"mynetwork: Each case makes one billed call to openai-compatible (mock-gpt-small). Cases: 1.",
	);
	expect(mock().control.requests).toHaveLength(1);
});
