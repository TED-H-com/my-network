import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import sharp from "sharp";
import { expect, it } from "vitest";
import { UI_LANGUAGES } from "../../shared/vocab.ts";
import { columns, menuImage, menuSize } from "./richmenu-layout.ts";

it("tiles both committed 2500 by 843 PNGs with three matching button columns", async () => {
	expect(menuSize).toEqual({ width: 2500, height: 843 });
	expect(columns.map(({ x, width }) => [x, x + width])).toEqual([
		[0, 833],
		[833, 1667],
		[1667, 2500],
	]);
	for (const language of UI_LANGUAGES) {
		const bytes = await readFile(menuImage(language));
		const approved = {
			en: "93829110f4feb30ed44218f1888189b2bd56236963e9ebd7fdb3bb7d1e90666d",
			"zh-TW": "86015e60319d9989819f83fc6326f88273d0e9af0951fb673854ef877e421ed7",
		};
		expect(createHash("sha256").update(bytes).digest("hex")).toBe(approved[language]);
		expect(bytes.length).toBeLessThanOrEqual(300000);
		expect(await sharp(bytes).metadata()).toMatchObject({ ...menuSize, format: "png" });
		const row = await sharp(bytes)
			.extract({ left: 0, top: 400, width: 2500, height: 1 })
			.removeAlpha()
			.raw()
			.toBuffer();
		const color = (x: number) => row.toString("hex", x * 3, x * 3 + 3);
		expect([color(832), color(833), color(1667)]).toEqual(["2347b0", "eff4ff", "bfd3fe"]);
	}
});
