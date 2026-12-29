import sharp from "sharp";
import { expect, it } from "vitest";
import { inspectPhoto } from "../../imaging/normalize.ts";

it("decodes pixels at the capture limit and rejects bigger or truncated pictures", async () => {
	for (const width of [8000, 8001]) {
		const bytes = await sharp({
			create: { width, height: 10000, channels: 3, background: "white" },
		})
			.jpeg()
			.toBuffer();
		if (width === 8000) {
			expect(await inspectPhoto(bytes)).toBe(1);
			const partial = bytes.subarray(0, Math.floor(bytes.length / 2));
			expect((await sharp(partial).metadata()).format).toBe("jpeg");
			await expect(inspectPhoto(partial)).rejects.toMatchObject({ code: "unsupported_media" });
		} else await expect(inspectPhoto(bytes)).rejects.toMatchObject({ code: "unsupported_media" });
	}
});
