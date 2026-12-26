import { copyFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { renderTestCard } from "../../../test/helpers/images.ts";
import { AppError } from "../../shared/errors.ts";
import { loadEvalSet } from "./index.ts";

let dir: string;
beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "card-eval-"));
});
afterEach(async () => {
	await rm(dir, { recursive: true, force: true });
});

async function render(file: string, lines: string[]) {
	const bytes = await renderTestCard({
		lines,
		width: 1400,
		height: 180 + lines.length * 90,
		format: file.endsWith(".png") ? "png" : "jpeg",
	});
	await writeFile(join(dir, file), bytes);
}

it("loads the synthetic cards in name order and diagnoses individual files", async () => {
	for (const name of ["sample", "example", "demo"]) {
		const file = `${name}.expected.json`;
		await copyFile(resolve("test/fixtures/eval", file), join(dir, file));
	}
	await render("sample.JPEG", [
		"見本花子",
		"サンプル株式会社",
		"取締役 設計部長",
		"https://sample.example.org/",
	]);
	await render("example.jpg", [
		"王範例",
		"範例科技",
		"研發處 協理",
		"台北市範例路一段1號",
		"(02) 0000-0000 分機 123",
	]);
	await render("example.back.png", [
		"Ada Example",
		"Example Technology",
		"Associate Vice President",
		"1 Example Rd, Taipei",
		"ada@example.com",
	]);
	await render("demo.png", [
		"Sam Placeholder",
		"Example Studios",
		"Director",
		"Mobile +1 202 555 0142",
		"Example Foundation",
		"Trustee",
		"sam@example.org",
	]);
	await render("orphan.jpg", ["No key"]);
	await render("invalid.jpg", ["This key is invalid"]);
	await render("unrecognized.jpg", ["Unknown method"]);
	await writeFile(join(dir, "alone.expected.json"), "{}");
	await writeFile(join(dir, "invalid.expected.json"), "{");
	await writeFile(join(dir, "unrecognized.expected.json"), '{"sharedContacts":[{"kind":"pager"}]}');
	await writeFile(join(dir, "notes.txt"), "ignored");

	const { cases, problems } = await loadEvalSet(relative(process.cwd(), dir));
	expect(cases.map((item) => item.name)).toEqual(["demo", "example", "sample"]);
	expect(cases[1]).toMatchObject({
		front: join(dir, "example.jpg"),
		back: join(dir, "example.back.png"),
		expected: { identities: [{ department: { local: "研發處", latin: "" } }] },
	});
	expect(cases[2]).toMatchObject({
		back: null,
		expected: { person: { name: { local: "見本花子", latin: "" } }, sharedContacts: [] },
	});
	expect(problems).toHaveLength(4);
	for (const file of [
		"alone.expected.json",
		"invalid.expected.json",
		"orphan.jpg",
		"unrecognized.expected.json",
	]) {
		expect(problems).toContainEqual(expect.stringContaining(file));
	}
	expect(problems).toContainEqual(expect.stringContaining("kind"));
});

it("requires a usable front and a readable directory", async () => {
	await expect(loadEvalSet(join(dir, "absent"))).rejects.toBeInstanceOf(AppError);
	await expect(loadEvalSet(join(dir, "absent"))).rejects.toMatchObject({ code: "bad_request" });
	await expect(loadEvalSet(dir)).rejects.toMatchObject({ code: "bad_request" });
	await render("only.back.jpg", ["Back"]);
	await writeFile(join(dir, "only.expected.json"), "{}");
	await expect(loadEvalSet(dir)).rejects.toMatchObject({
		code: "bad_request",
		message: expect.stringContaining("only.expected.json"),
	});
});

it("rejects ambiguous fronts and misspelled fields while retaining file names", async () => {
	await render("two.jpg", ["Front"]);
	await render("two.png", ["Other front"]);
	await writeFile(join(dir, "two.expected.json"), "{}");
	await render("typo.jpg", ["Name"]);
	await writeFile(join(dir, "typo.expected.json"), '{"perosn":{}}');
	await expect(loadEvalSet(dir)).rejects.toMatchObject({
		code: "bad_request",
		details: {
			problems: [
				expect.stringContaining("two.expected.json"),
				expect.stringContaining("typo.expected.json"),
			],
		},
	});
});
