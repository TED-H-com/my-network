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
import { wangDaming } from "../../../test/helpers/people.ts";
import { previewImport } from "../../server/domain/import.ts";
import { savePerson } from "../../server/domain/people.ts";
import { FACE_MODEL_ID } from "../../server/face/models.ts";
import { formatPreview, importCommand } from "./import.ts";

const card = (...lines: string[]) =>
	["BEGIN:VCARD", "VERSION:3.0", ...lines, "END:VCARD", ""].join("\r\n");

it("counts roles across clean rows and shows every row and both scripts with --roles", async () => {
	const ctx = await localCliRuntime();
	await savePerson(ctx, null, { edit: wangDaming(), baseUpdatedAt: null }, "owner");
	const file =
		card("FN:Ada Kite", "ORG:範例科技股份有限公司", "TITLE:Pilot") +
		card(
			"FN:Bo Cloud",
			"ORG:雲織",
			"X-COMPANY-ENGLISH-NAME:Cloud Loom",
			"TITLE:設計師",
			"X-TITLE-ENGLISH:Designer",
		) +
		card("FN:Cy Moon", "ORG:範例科技股份有限公司") +
		card("FN:Dee Star");
	const preview = await previewImport(ctx, Buffer.from(file));
	const header = [
		"Format: vcard",
		"Encoding: utf-8",
		"Contacts: 4",
		"Unmapped columns: none",
		"Skipped items: 0",
		"Roles: 2 with existing organizations, 1 with new organizations",
	];
	expect(formatPreview(preview).split("\n")).toEqual(header);
	expect(formatPreview(preview, true).split("\n")).toEqual([
		...header,
		"#1 Ada Kite",
		"  Pilot — 範例科技股份有限公司 → existing organization: 範例科技股份有限公司 / Example Technology Co., Ltd.",
		"#2 Bo Cloud",
		"  設計師 / Designer — 雲織 / Cloud Loom → new organization",
		"#3 Cy Moon",
		"  範例科技股份有限公司 → existing organization: 範例科技股份有限公司 / Example Technology Co., Ltd.",
		"#4 Dee Star",
	]);
});

it("lists each role of a flagged row and counts roles on omitted rows too", async () => {
	const ctx = await localCliRuntime();
	const file =
		card(
			"FN:Ada Kite",
			"ORG:Paper Moon",
			"ORG:Sky Loom",
			"PHOTO;VALUE=uri:https://example.test/p",
		) + card("FN:Bo Cloud", "ORG:Star Kite");
	const preview = await previewImport(ctx, Buffer.from(file));
	expect(formatPreview(preview).split("\n").slice(4)).toEqual([
		"Skipped items: 1",
		"Roles: 0 with existing organizations, 3 with new organizations",
		"#1 Ada Kite",
		"  Paper Moon → new organization",
		"  Sky Loom → new organization",
		"  Skipped: Photo is a link and was not fetched",
	]);
});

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
