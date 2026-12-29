import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { cliStorage, localCliRuntime, runCli } from "../../../test/helpers/cli.ts";
import { insertPhoto } from "../../../test/helpers/faces.ts";
import { contact, person, personWithTags, wangDaming } from "../../../test/helpers/people.ts";
import { createTestRuntime } from "../../../test/helpers/runtime.ts";
import { Hold, readsTable } from "../../../test/helpers/staging.ts";
import * as bootstrap from "../../server/bootstrap.ts";
import { deletePerson } from "../../server/domain/lifecycle.ts";
import { savePerson } from "../../server/domain/people.ts";
import { ensureTag } from "../../server/domain/tags.ts";
import { parseJsonExport } from "../../server/export/json.ts";
import { newId } from "../../shared/ids.ts";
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

it('exports every contact of --ids "A, B", as v0.1.0 did', async ({ onTestFinished }) => {
	const runtime = await createTestRuntime();
	onTestFinished(() => runtime.dispose());
	const { ctx, dataDir } = runtime;
	const save = async (latin: string) =>
		(await savePerson(ctx, null, { edit: person({ latin }), baseUpdatedAt: null }, "owner")).id;
	const first = await save("Ida Export");
	const second = await save("Jon Export");
	const file = join(dataDir, "export.json");
	for (const ids of [`${first},${second}`, `${first}, ${second}`]) {
		await runCli(
			exportCommand,
			dataDir,
			["export", "json", "--out", file, "--force", "--ids", ids],
			cliStorage(dataDir),
		);
		const people = parseJsonExport(await readFile(file, "utf8")).people;
		expect(people.map((p) => p.id)).toEqual([first, second]);
	}
});

it("says how many listed IDs an export left out, in every format", async ({ onTestFinished }) => {
	const runtime = await createTestRuntime();
	onTestFinished(() => runtime.dispose());
	const { ctx, dataDir } = runtime;
	const save = async (latin: string) =>
		(await savePerson(ctx, null, { edit: person({ latin }), baseUpdatedAt: null }, "owner")).id;
	const first = await save("Ida Export");
	const second = await save("Jon Export");
	const mixed = `${first}, ${newId()}, not-an-id, ${second}, ${first}`;
	for (const format of ["json", "vcf", "csv", "google-csv"]) {
		const file = join(dataDir, `contacts-${format}`);
		const run = async (ids: string) =>
			(
				await runCli(
					exportCommand,
					dataDir,
					["export", format, "--out", file, "--force", "--ids", ids],
					cliStorage(dataDir),
				)
			).stderr;
		expect(await run(mixed), format).toEqual([
			"mynetwork: 2 of 4 listed IDs matched no contact to export and were left out (unknown, merged, deleted, or excluded by --status or --self).",
		]);
		if (format === "json") {
			const people = parseJsonExport(await readFile(file, "utf8")).people;
			expect(people.map((p) => p.id)).toEqual([first, second]);
		}
		expect(await run(newId()), format).toEqual([
			"mynetwork: 1 of 1 listed ID matched no contact to export and was left out (unknown, merged, deleted, or excluded by --status or --self).",
		]);
		expect(await run(`${second},${first}`), format).toEqual([]);
	}
});

it.each(["json", "csv", "vcf", "google-csv"])(
	"CLI %s writes the whole contact when deleted mid-read",
	async (format) => {
		const rt = await createTestRuntime();
		onTestFinished(() => rt.dispose());
		const edit = personWithTags("Ana", 1);
		edit.contacts = [contact("email", "ana@example.org")];
		const saved = await savePerson(rt.ctx, null, { edit, baseUpdatedAt: null }, "owner");
		const output = join(rt.dataDir, "selection");
		const hold = new Hold(readsTable("person"));
		// Attach the staging plugin to the actual CLI runtime after startup. Keep the real file and connections.
		const open = bootstrap.createRuntime;
		using spy = vi.spyOn(bootstrap, "createRuntime");
		spy.mockImplementationOnce(async (...args) => {
			const original = await open(...args);
			return { ...original, ctx: { ...original.ctx, db: original.ctx.db.withPlugin(hold) } };
		});
		const run = runCli(
			exportCommand,
			rt.dataDir,
			["export", format, "--out", output, "--ids", [saved.id, saved.id, newId()].join(",")],
			cliStorage(rt.dataDir),
		);
		try {
			await Promise.race([
				hold.reached,
				run.then(() => {
					throw Error("CLI missed the staged read");
				}),
			]);
			await deletePerson(rt.ctx, saved.id, { deleteCards: false }, "owner");
		} finally {
			hold.release();
		}
		expect((await run).stderr).toEqual([expect.stringContaining("1 of 2 listed IDs")]);
		const text = await readFile(output, "utf8");
		expect(text).toContain("ana@example.org");
		expect(text).toContain("Group 1");
	},
);
