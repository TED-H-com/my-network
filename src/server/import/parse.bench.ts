// Run with Node directly. Build equivalent files outside the timed section.

import { strictEqual } from "node:assert";
import { Buffer } from "node:buffer";
import { performance } from "node:perf_hooks";
import { stdout } from "node:process";
import { parseImportFile } from "./index.ts";

for (const format of ["vcard", "generic-csv"]) {
	const vcard = format === "vcard";
	const rows = Array.from({ length: 20_000 }, (_, i) =>
		vcard
			? `BEGIN:VCARD\r\nVERSION:3.0\r\nFN:王大明 David ${i}\r\nORG:Lab\r\nTEL:555${10000 + i}\r\nEMAIL:d${i}@example.test\r\nEND:VCARD\r\n`
			: `王大明 David ${i},Lab,555${10000 + i},d${i}@example.test\r\n`,
	);
	const bytes = Buffer.from((vcard ? "" : "Name,Company,Phone,Email\r\n") + rows.join(""));
	const times: number[] = [];
	for (let i = 0; i < 6; i++) {
		const start = performance.now();
		const result = parseImportFile(bytes);
		const ms = performance.now() - start;
		strictEqual(result.format, format);
		strictEqual(result.contacts.length, 20_000);
		if (i > 0) times.push(ms);
	}
	const medianMs = times.toSorted((a, b) => a - b)[2];
	stdout.write(`${JSON.stringify({ format, bytes: bytes.length, times, medianMs })}\n`);
}
