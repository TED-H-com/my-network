import { copyFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import QRCode from "qrcode";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { renderTestCard } from "../../../test/helpers/images.ts";
import { createTestRuntime } from "../../../test/helpers/runtime.ts";
import { MOCK_API_KEY } from "../../../tools/mock-upstream/server.ts";
import { useMockUpstream } from "../../../tools/mock-upstream/testkit.ts";
import { emptyExtraction } from "../../shared/extraction.ts";
import { read } from "./adapter.ts";
import { loadEvalSet } from "./load.ts";

describe("evaluation adapter", () => {
	const mock = useMockUpstream();

	it("reads both sides and a QR code through the card jobs without adding a card to the installation", async () => {
		const runtime = await createTestRuntime();
		const { dataDir, ctx } = runtime;
		try {
			await copyFile(
				"test/fixtures/eval/example.expected.json",
				join(dataDir, "example.expected.json"),
			);
			const code = await QRCode.toBuffer("mailto:ada@example.com", { width: 240 });
			const front = await sharp(await renderTestCard({ lines: ["王範例"] }))
				.composite([{ input: code, left: 600, top: 200 }])
				.png()
				.toBuffer();
			await writeFile(join(dataDir, "example.png"), front);
			await writeFile(
				join(dataDir, "example.back.jpg"),
				await renderTestCard({ lines: ["Ada Example"] }),
			);
			const {
				cases: [item],
			} = await loadEvalSet(dataDir);
			if (!item) throw new Error("Missing evaluation case");
			mock().control.enqueue({ value: emptyExtraction() });
			const settings = {
				provider: "openai-compatible" as const,
				baseUrl: mock().url,
				model: "mock-gpt-small",
				apiKey: MOCK_API_KEY,
			};
			const result = await read(ctx, settings, item, new AbortController().signal);
			expect(result.model).toBe(settings.model);
			expect(result.usage.inputTokens).toBeGreaterThan(0);
			expect(JSON.stringify(result.extraction)).toContain("ada@example.com");
			expect(mock().control.requests).toMatchObject([{ imageCount: 2, responseStatus: 200 }]);
			await expect(read(ctx, settings, item, AbortSignal.abort())).rejects.toMatchObject({
				name: "AbortError",
			});
			expect(await ctx.db.selectFrom("card").select("id").execute()).toEqual([]);
			expect(await ctx.db.selectFrom("job").select("id").execute()).toEqual([]);
			expect(await ctx.db.selectFrom("blob").select("sha256").execute()).toEqual([]);
		} finally {
			await runtime.dispose();
		}
	});
});
