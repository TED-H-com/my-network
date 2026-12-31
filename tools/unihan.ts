import { readFileSync, statSync, writeFileSync } from "node:fs";
import { brotliCompressSync } from "node:zlib";

export function strokeTable(source: string) {
	if (!/^# Unicode Version 18\.0\.0\r?$/m.test(source)) throw new Error("Expected Unicode 18.0.0");
	const counts = Buffer.alloc(0x110000);
	let end = 0;
	for (const line of source.split(/\r?\n/)) {
		if (!line.includes("\tkTotalStrokes\t")) continue;
		const match = /^U\+([0-9A-F]{4,6})\tkTotalStrokes\t([1-9]\d?)$/.exec(line);
		if (!match) throw new Error("Invalid kTotalStrokes row");
		const point = Number(`0x${match[1]}`);
		if (counts[point] !== 0) throw new Error("Duplicate or invalid code point");
		counts[point] = Number(match[2]);
		end = Math.max(end, point + 1);
	}
	if (!end) throw new Error("Missing kTotalStrokes");
	return counts.subarray(0, end);
}

export function generate(path: string) {
	// This build tool reads a local release file. Refuse oversized inputs before loading it.
	if (statSync(path).size > 16 * 1024 * 1024) throw new Error("Unihan file exceeds 16 MiB");
	const packed = brotliCompressSync(strokeTable(readFileSync(path, "utf8"))).toString("base64");
	return `// Generated from Unicode 18.0.0 Unihan_IRGSources.txt (kTotalStrokes). See third_party/unihan.
// Regenerate with node tools/unihan.ts /path/to/Unihan_IRGSources.txt
import { brotliDecompressSync } from "node:zlib";

// One byte per code point, zero for missing entries.
const counts = brotliDecompressSync(
\tBuffer.from(
\t\t"${packed}",
\t\t"base64",
\t),
);

export function strokeCount(point: number): number | undefined {
\treturn counts[point] || undefined;
}
`;
}

if (import.meta.main) {
	const path = process.argv[2];
	if (!path) throw new Error("Usage: node tools/unihan.ts /path/to/Unihan_IRGSources.txt");
	writeFileSync(new URL("../src/server/domain/strokes.ts", import.meta.url), generate(path));
}
