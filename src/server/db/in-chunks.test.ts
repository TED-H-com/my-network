import { expect, it } from "vitest";
import { inChunks } from "./util.ts";

it("returns every row of a chunk that yields more rows than a call accepts as arguments", async () => {
	const parts: number[][] = [];
	const rows = await inChunks([1, 1, 2], async (part) => {
		parts.push(part);
		return Array.from({ length: 250_000 }, (_, i) => i);
	});
	expect(parts).toEqual([[1, 2]]);
	expect(rows).toHaveLength(250_000);
	expect(rows.at(-1)).toBe(249_999);
});
