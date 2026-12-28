import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { cliStorage, localCliRuntime, runCli } from "../../../test/helpers/cli.ts";
import { insertPhoto } from "../../../test/helpers/faces.ts";
import { wangDaming } from "../../../test/helpers/people.ts";
import { createTestRuntime } from "../../../test/helpers/runtime.ts";
import { savePerson } from "../../server/domain/people.ts";
import { ensureTag } from "../../server/domain/tags.ts";
import { exportCommand } from "./export.ts";

it("lists both category IDs for a folded tag collision and rejects format-specific options separately", async ({
	onTestFinished,
}) => {
	const runtime = await createTestRuntime();
	onTestFinished(() => runtime.dispose());
	const { ctx, dataDir } = runtime;
	const at = ctx.now().toISOString();
	const industry = await ensureTag(ctx.db, at, { category: "industry", name: "半導體" });
	const custom = await ensureTag(ctx.db, at, { category: "custom", name: "半导体" });
	const reject = (args: string[], message: string) =>
		runCli(
			exportCommand,
			dataDir,
			["export", "csv", "--out", join(dataDir, "contacts.csv"), ...args],
			cliStorage(dataDir),
			{ code: "bad_request", message },
		);
	await reject(
		["--tag", "半导体"],
		`Multiple tags named 半导体. Use --tag-ids with one of industry ${industry.id}, custom ${custom.id}.`,
	);
	for (const options of [
		["--vcard", "4.0"],
		["--photos"],
		["--audience", "public"],
		["--layout", "identity"],
		["--extension", "pause"],
	])
		await reject(options, "Use vCard options only with export vcf.");
	await reject(["--prefer", "latin"], "--prefer requires vcf or google-csv.");
});

it("omits an available portrait by default and embeds it only with --photos", async () => {
	const ctx = await localCliRuntime();
	const { dataDir } = ctx.config;
	const { id } = await savePerson(ctx, null, { edit: wangDaming(), baseUpdatedAt: null }, "owner");
	await insertPhoto(ctx, { personId: id });
	const file = join(dataDir, "contacts.vcf");
	const read = async (...args: string[]) => {
		await runCli(exportCommand, dataDir, ["export", "vcf", "--out", file, ...args]);
		return readFile(file, "utf8");
	};
	const without = await read();
	expect(without).toContain("BEGIN:VCARD");
	expect(without).not.toContain("PHOTO");
	expect(await read("--photos", "--force")).toContain("PHOTO");
});
