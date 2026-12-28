import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
	cliDir,
	haveModels,
	installed,
	localCliRuntime,
	runCli,
} from "../../../test/helpers/cli.ts";
import { renderTestCard } from "../../../test/helpers/images.ts";
import { FACE_MODEL_ID } from "../../server/face/models.ts";
import { importCommand } from "./import.ts";

const card = (...lines: string[]) =>
	["BEGIN:VCARD", "VERSION:3.0", ...lines, "END:VCARD", ""].join("\r\n");
it("shows skipped fields under email or phone when names are absent and omits clean contacts", async () => {
	const dir = await cliDir();
	const file = join(dir, "input.vcf");
	const photo = "PHOTO;VALUE=uri:https://example.invalid/p";
	await writeFile(
		file,
		card("EMAIL:ada@example.com", photo) + card("TEL:+12125550123", photo) + card("FN:David Wang"),
	);
	const { stdout } = await runCli(importCommand, dir, ["import", file]);
	expect(stdout).toContain("Unmapped columns: none");
	expect(stdout.filter((line) => line.startsWith("#"))).toEqual([
		"#1 ada@example.com",
		"#2 +12125550123",
	]);
});

it.skipIf(!haveModels)(
	"scans imported portraits, reports a damaged photo and keeps both contacts",
	async () => {
		const dir = await cliDir();
		const file = join(dir, "photos.vcf");
		const photo = "PHOTO;ENCODING=b;TYPE=JPEG:";
		await writeFile(
			file,
			card("FN:David Wang", photo + (await renderTestCard()).toString("base64")) +
				card("FN:Ada Lin", `${photo}/9j/AA==`),
		);
		const { stdout } = await runCli(
			importCommand,
			dir,
			["import", file, "--apply"],
			{ MYNETWORK_FACE_MODELS: "manual", MYNETWORK_MODEL_DIR: installed },
			{
				code: "bad_request",
				message: "Some contacts or photos could not be imported. See the report above.",
			},
		);
		expect(stdout).toContain("Created: 2, merged: 0, skipped: 0, failed: 1");
		expect(stdout.at(-1)).toBe("  #2 failed: Contact saved, but the photo could not be processed");
		const ctx = await localCliRuntime(dir);
		expect(await ctx.db.selectFrom("person").select("id").execute()).toHaveLength(2);
		expect(await ctx.db.selectFrom("person_photo").select("faces_model").execute()).toEqual([
			{ faces_model: FACE_MODEL_ID },
		]);
	},
);
