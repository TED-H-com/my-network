import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { renderTestCard } from "../../../test/helpers/images.ts";
import { loadEvalSet } from "./load.ts";

it("orders cases by stem even when suffixes reverse filename order and ignores image directories", async () => {
	const dir = await mkdtemp(join(tmpdir(), "card-eval-"));
	try {
		await mkdir(join(dir, "folder.jpg"));
		// The hyphen sorts before the dot in "wang.jpg" but after the end of "wang".
		for (const [name, local] of [
			["wang-2", "王小明"],
			["wang", "王大明"],
			["wu", "吳小明"],
		] as const) {
			await writeFile(join(dir, `${name}.jpg`), await renderTestCard({ lines: [local] }));
			await writeFile(
				join(dir, `${name}.expected.json`),
				JSON.stringify({ person: { name: { local } } }),
			);
		}
		const { cases, problems } = await loadEvalSet(dir);
		expect(problems).toEqual([]);
		expect(cases.map((item) => [item.name, item.expected.person.name.local])).toEqual([
			["wang", "王大明"],
			["wang-2", "王小明"],
			["wu", "吳小明"],
		]);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
