import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliDecompressSync } from "node:zlib";
import { expect, it } from "vitest";
import { strokeCount } from "../src/server/domain/strokes.ts";
import { generate, strokeTable } from "./unihan.ts";

const header = "# Unicode Version 18.0.0\r\n";
const sample = `${header}U+20000\tkTotalStrokes\t2\r\nU+738B\tkRSUnicode\t96.0\r\nU+738B\tkTotalStrokes\t4\r\n`;

it("extracts only kTotalStrokes by code point with zero-filled gaps", () => {
	const expected = Buffer.alloc(0x20001);
	expected[0x738b] = 4;
	expected[0x20000] = 2;
	expect(strokeTable(sample).equals(expected)).toBe(true);
});
it("requires the pinned release, unique points and one count in 1..99", () => {
	expect(() => strokeTable(sample.replace("18.0", "17.0"))).toThrow("Unicode 18");
	expect(() => strokeTable(header)).toThrow("Missing");
	for (const line of [
		"U+738B\tkTotalStrokes\t1",
		"U+110000\tkTotalStrokes\t1",
		"U+3400\tkTotalStrokes\t1 2",
		"U+3400\tkTotalStrokes\t0",
		"U+3400\tkTotalStrokes\t100",
	])
		expect(() => strokeTable(sample + line)).toThrow();
	expect(strokeTable(`${header}U+10FFFF\tkTotalStrokes\t99`)[0x10ffff]).toBe(99);
});
it("writes the packed source at the 16 MiB input limit and refuses one extra byte", () => {
	const dir = mkdtempSync(join(tmpdir(), "mn-unihan-"));
	try {
		const path = join(dir, "Unihan_IRGSources.txt");
		const data = sample.padEnd(16 * 1024 * 1024, " ");
		writeFileSync(path, data);
		const source = generate(path);
		expect(source).toContain("Unicode 18.0.0 Unihan_IRGSources.txt");
		const payload = /"([A-Za-z0-9+/=]{16,})"/.exec(source)?.[1] ?? "";
		expect(brotliDecompressSync(Buffer.from(payload, "base64")).equals(strokeTable(sample))).toBe(
			true,
		);
		writeFileSync(path, `${data} `);
		expect(() => generate(path)).toThrow("16 MiB");
	} finally {
		rmSync(dir, { recursive: true });
	}
});
it("requires a command line source path", () => {
	expect(() => execFileSync(process.execPath, ["tools/unihan.ts"], { stdio: "pipe" })).toThrow(
		/Usage/,
	);
});
it("ships all 102999 counts in a compact server module", () => {
	const module = readFileSync(new URL("../src/server/domain/strokes.ts", import.meta.url));
	expect(module.length).toBe(28112);
	let entries = 0;
	for (let p = 0; p <= 0x10ffff; p++) if (strokeCount(p)) entries++;
	expect(entries).toBe(102999);
	expect([..."張陳王林黃歐蔡𠀀"].map((c) => strokeCount(c.codePointAt(0) ?? 0))).toEqual([
		11, 10, 4, 8, 12, 15, 15, 2,
	]);
	expect(strokeCount(65)).toBeUndefined();
	expect(strokeCount(0x10ffff)).toBeUndefined();
});
