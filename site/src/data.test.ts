import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import sharp from "sharp";
import { expect, it } from "vitest";
import { renderDigitalCard } from "../../src/server/print/digital-card.ts";
import { personDetailSchema } from "../../src/shared/model.ts";
import { UI_LANGUAGES } from "../../src/shared/vocab.ts";
import { copy, releaseTag, repo, tools } from "./copy.ts";
import report from "./data/bench.json" with { type: "json" };
import { selectBench, timing } from "./data/bench-selection.ts";
import { people } from "./data/people.ts";
import manifest from "./data/screens.json" with { type: "json" };
import { screens } from "./data/screens.ts";
import { chooseLanguage } from "./language.ts";

it("honours supported query and stored choices before any Chinese preference", () => {
	expect(chooseLanguage("en", "zh-TW", ["zh"])).toBe("en");
	expect(chooseLanguage("zh-TW", "en", ["en"])).toBe("zh-TW");
	expect(chooseLanguage("de", "en", ["zh-TW"])).toBe("en");
	expect(chooseLanguage(null, null, ["fr", "ZH-Hant"])).toBe("zh-TW");
	expect(chooseLanguage(null, "es", ["fr", "zh"])).toBe("zh-TW");
	expect(chooseLanguage(null, null, [])).toBe("en");
});

it("selects exact benchmark tuples without relying on ordering", () => {
	const tables = selectBench(report.rows.toReversed());
	expect(tables.map((group) => group.rows.length)).toEqual([4, 9, 6]);
	const cells = tables.flatMap((group) => group.rows.flatMap((row) => row.cells));
	expect(cells).toHaveLength(30);
	const samples = report.rows.map((row) => {
		if (row.size !== (row.suite === "import" ? "5000 contacts" : "5000 people")) return row;
		if (row.suite === "api" && row.name === "GET /api/people" && row.dialect === "sqlite")
			return { ...row, median: 13.7, p95: 14 };
		if (row.suite === "import" && row.name === "vCard 3.0 preview" && row.dialect === "sqlite")
			return { ...row, median: 411, p95: 433 };
		if (row.suite === "import" && row.name === "vCard 3.0 apply" && row.dialect === "postgres")
			return { ...row, median: 5432, p95: 5540 };
		return row;
	});
	const measured = selectBench(samples.toReversed());
	expect(measured[0]?.rows[0]?.cells[0]).toBe("13.7 / 14.0 ms");
	expect(measured.at(-1)?.rows.at(-2)?.cells[0]).toBe("411 / 433 ms");
	expect(measured.at(-1)?.rows.at(-1)?.cells[1]).toBe("5.4 / 5.5 s");
	expect(timing({ median: 995, p95: 1000 })).toBe("995 ms / 1.0 s");
	expect(() =>
		selectBench(
			report.rows.filter(
				(row) =>
					!(
						row.suite === "api" &&
						row.name === "GET /api/people" &&
						row.dialect === "postgres" &&
						row.size === "5000 people"
					),
			),
		),
	).toThrow(/Missing benchmark/);
});

for (const language of UI_LANGUAGES) {
	const file = language === "en" ? "README.en.md" : "README.md";
	const readme = readFileSync(resolve(import.meta.dirname, "../..", file), "utf8");

	it(`links to the same release and uses the install steps and HTTP reference from ${file}`, () => {
		expect(readme).toContain(`[${copy.release[language]}](${repo}/releases/tag/${releaseTag})`);
		expect(copy.commands[0]?.[language]).toBe(
			`git clone --branch main ${repo}.git && cd my-network`,
		);
		expect(copy.commands[2]?.[language]).toContain(
			language === "en" ? "private setup link" : "私人設定連結",
		);
		expect(readme).toContain(copy.commands.map((line) => line[language]).join("\n"));
		expect(readme).toContain(`](docs/${copy.apiFile[language]})`);
	});

	it(`lists the MCP tools and scopes documented in ${file}`, () => {
		const documented = readme.split("\n").flatMap((line) => {
			const [names, scope] = line.split(" | ");
			if (!names || (scope !== "read" && scope !== "write")) return [];
			return Array.from(names.matchAll(/`(\w+)`/g), ([, name]) => [name, scope]);
		});
		expect(tools.map(([name, scope]) => [name, scope]).sort()).toEqual(documented.sort());
	});

	it(`shows only timings reported in ${file}, including the import preview and apply steps`, () => {
		for (const group of selectBench(report.rows))
			for (const { cells } of group.rows) for (const cell of cells) expect(readme).toContain(cell);
	});
}

it("indexes a real WebP at the right CSS size for each screen and language", async () => {
	expect(manifest).toHaveLength(Object.keys(screens).length * UI_LANGUAGES.length);
	for (const [screen, device] of Object.entries(screens))
		for (const language of UI_LANGUAGES) {
			const file = `${screen}-${device}-${language}.webp`;
			const entry = manifest.find((item) => item.file === file);
			const width = device === "phone" ? 390 : 1440;
			const image = await sharp(resolve(import.meta.dirname, "../public/screens", file)).metadata();
			const scale = image.width / width;
			expect([1, 2]).toContain(scale);
			expect(image.format).toBe("webp");
			expect(entry).toEqual({
				screen,
				device,
				language,
				file,
				width,
				height: image.height / scale,
			});
			if (device === "desktop") expect(entry?.height).toBe(900);
			else expect(entry?.height).toBeLessThanOrEqual(844 * 2.5);
		}
});

it("renders every typed role and reports exactly the fields dropped from a large QR", () => {
	expect(people.map((person) => person.identities.length)).toEqual([3, 1]);
	for (const entry of people) {
		const person = personDetailSchema.parse(entry);
		for (const identity of person.identities) {
			const options = {
				language: "en",
				size: "90x54",
				accent: "#1e3a8a",
				template: "classic",
				script: "both",
				productId: "My Network",
			} as const;
			const full = renderDigitalCard(person, identity.id, options);
			expect(full.qr).toBe("full");
			expect(full.qrText).toContain(person.name.latin);
			const address = identity.contacts.find((item) => item.kind === "address");
			if (address) address.value = "潮".repeat(600);
			const reduced = renderDigitalCard(person, identity.id, options);
			expect(reduced.qr).toBe("reduced:address");
			expect(reduced.qrText).not.toContain("ADR;");
			expect(reduced.overflow.length).toBeGreaterThan(0);
		}
	}
});
