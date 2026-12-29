import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { loadConfig } from "./config.ts";

function configVariables() {
	// Zod reads each declared field even when the environment is empty.
	const names = new Set<string>();
	const env = new Proxy<Record<string, string | undefined>>(
		{},
		{
			get(_, key) {
				if (typeof key === "string" && key.startsWith("MYNETWORK_")) names.add(key);
				return undefined;
			},
		},
	);
	loadConfig(env);
	return names;
}

function readmeVariables(text: string, header: string) {
	const lines = text.split(/\r?\n/);
	const start = lines.indexOf(header);
	expect(start, header).toBeGreaterThanOrEqual(0);
	expect(lines[start + 1]).toBe("|---|---|---|");
	const names = new Set<string>();
	for (const line of lines.slice(start + 2)) {
		if (!line.trim()) break;
		const name = /^\| `(MYNETWORK_[A-Z0-9_]+)` \| [^|]+ \| [^|]+ \|$/.exec(line)?.[1];
		if (!name) throw new Error(`Invalid configuration row: ${line}`);
		names.add(name);
	}
	return names;
}

it("documents every server environment variable in .env.example and both languages", () => {
	const required = configVariables();
	expect(required.size).toBeGreaterThan(0);
	const read = (file: string) => readFileSync(new URL(`../../${file}`, import.meta.url), "utf8");
	// Some defaults (including automatic proxy detection) require leaving the assignment commented.
	const example = new Set<string>();
	for (const [, name] of read(".env.example").matchAll(/^(?:# )?(MYNETWORK_[A-Z0-9_]+)=/gm)) {
		if (name) example.add(name);
	}
	for (const [file, names] of [
		[".env.example", example],
		["README.en.md", readmeVariables(read("README.en.md"), "| Variable | Default | Meaning |")],
		["README.md", readmeVariables(read("README.md"), "| 變數 | 預設 | 說明 |")],
	] as const) {
		// LINE is API/CLI only until the owner interface ships.
		if (file !== ".env.example") {
			const api = read(file === "README.md" ? "docs/api.zh-TW.md" : "docs/api.md");
			if (api.includes("`MYNETWORK_TEST_LINE_ORIGIN`")) names.add("MYNETWORK_TEST_LINE_ORIGIN");
		}
		expect(
			[...required].filter((name) => !names.has(name)),
			`Missing in ${file}`,
		).toEqual([]);
	}
});
