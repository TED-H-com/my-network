import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { readDestinationSchema } from "./api.ts";
import { parseUrl } from "./url.ts";

it("parses a URL and returns null for text that is not one", () => {
	expect(parseUrl("https://llm.example/v1")?.host).toBe("llm.example");
	expect(parseUrl("not a url")).toBeNull();
	expect(parseUrl("")).toBeNull();
});

it("checks a custom endpoint where URL.parse does not exist, as in Safari before 18", () => {
	const parse = Object.getOwnPropertyDescriptor(URL, "parse");
	Reflect.deleteProperty(URL, "parse");
	try {
		expect("parse" in URL).toBe(false);
		const destination = { provider: "openai-compatible", baseUrl: "https://llm.example/v1" };
		expect(readDestinationSchema.parse(destination)).toEqual(destination);
		for (const baseUrl of [
			"https://name@llm.example/v1",
			"https://llm.example/v1?key=1",
			"https://llm.example/v1#part",
		])
			expect(readDestinationSchema.safeParse({ ...destination, baseUrl }).success).toBe(false);
	} finally {
		if (parse) Object.defineProperty(URL, "parse", parse);
	}
	expect(typeof URL.parse).toBe("function");
});

it("keeps URL.parse and URL.canParse out of code the browser runs", () => {
	const root = join(import.meta.dirname, "..");
	const files = ["shared", "web"].flatMap((dir) =>
		readdirSync(join(root, dir), { recursive: true, encoding: "utf8" })
			.filter((file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file))
			.map((file) => join(dir, file)),
	);
	expect(files.length).toBeGreaterThan(100);
	const uses = files.filter((file) =>
		/URL\.(?:parse|canParse)\(/.test(readFileSync(join(root, file), "utf8")),
	);
	expect(uses).toEqual([]);
});
