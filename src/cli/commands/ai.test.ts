import { expect, it } from "vitest";
import { cliProvider, cliStorage, runCli } from "../../../test/helpers/cli.ts";
import { createTestRuntime } from "../../../test/helpers/runtime.ts";
import { useMockUpstream as mockUpstream } from "../../../tools/mock-upstream/testkit.ts";
import { meteredLLM } from "../../server/domain/ai-usage.ts";
import { resolveLlmSettings } from "../../server/domain/settings.ts";
import { aiCommands } from "./ai.ts";

const mock = mockUpstream();
it("prints zero limits literally, preserves omitted limits and refuses clear mixed with any update", async ({
	onTestFinished,
}) => {
	const runtime = await createTestRuntime();
	onTestFinished(() => runtime.dispose());
	const { dataDir } = runtime;
	const limits = (args: string[], message?: string) =>
		runCli(
			aiCommands,
			dataDir,
			["ai", "limits", ...args],
			cliStorage(dataDir),
			message ? { code: "bad_request", message } : undefined,
		);
	expect((await limits([])).stdout).toEqual([
		"Monthly limits: calls unlimited, tokens unlimited, warning 80%",
	]);
	expect((await limits(["--calls", "0"])).stdout).toEqual([
		"Monthly limits: calls 0, tokens unlimited, warning 80%",
	]);
	expect((await limits(["--tokens", "0"])).stdout).toEqual([
		"Monthly limits: calls 0, tokens 0, warning 80%",
	]);
	await limits(["--warning", "60"]);
	for (const option of ["--calls", "--tokens", "--warning"])
		await limits(["--clear", option, "5"], "Use --clear on its own");
	await limits(["--tokens", "2.5"], "Expected a nonnegative integer");
	expect((await limits([])).stdout).toEqual(["Monthly limits: calls 0, tokens 0, warning 60%"]);
});

it("labels the same metered probe by purpose and by provider and model", async ({
	onTestFinished,
}) => {
	const runtime = await createTestRuntime(cliProvider(mock().url), {
		now: () => new Date("2026-05-10T12:00:00Z"),
	});
	onTestFinished(() => runtime.dispose());
	const { ctx, dataDir } = runtime;
	const settings = await resolveLlmSettings(ctx);
	expect.assert(settings);
	await meteredLLM(ctx, "probe", settings).probe();
	const usage = mock().control.requests[0]?.usage;
	expect.assert(usage);
	const { stdout } = await runCli(
		aiCommands,
		dataDir,
		["ai", "usage", "--month", "2026-05"],
		cliStorage(dataDir),
	);
	const counts = `1  1  ${usage.inputTokens}  ${usage.outputTokens}`;
	expect(stdout).toEqual(
		expect.arrayContaining([`${counts}  probe`, `${counts}  openai-compatible mock-gpt-small`]),
	);
});
