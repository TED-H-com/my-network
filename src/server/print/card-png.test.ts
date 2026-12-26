import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { bilingual } from "../../shared/bilingual.ts";
import { CARD_TEMPLATES, type DigitalCard, renderCardSvg } from "../../shared/cardsvg.ts";
import { decodeCodes } from "../qr/decode.ts";
import { cardSvgToPng } from "./card-png.ts";

const qrText = [
	"BEGIN:VCARD",
	"VERSION:3.0",
	"N:王;大明;;;",
	"FN:王大明",
	"ORG:範例科技股份有限公司",
	"TITLE:協理",
	"EMAIL:david@example.com",
	"TEL:+886912345678",
	"END:VCARD",
	"",
].join("\r\n");
const card: DigitalCard = {
	name: bilingual("王大明", "David Wang"),
	reading: "",
	organization: bilingual("範例科技股份有限公司", "Example Technology Co., Ltd."),
	department: bilingual("行銷部", "Marketing"),
	titles: [bilingual("協理", "Associate Vice President")],
	contacts: [
		{ kind: "email", value: "david@example.com", valueLatin: "", label: "Email", extension: "" },
	],
	qrText,
	photoDataUrl: null,
};
const options = {
	widthMm: 90,
	heightMm: 54,
	template: "modern",
	script: "both",
	accent: "#1e3a8a",
	kindLabels: {},
} as const;

describe("cardSvgToPng", () => {
	it.each(CARD_TEMPLATES)(
		"round-trips the Chinese vCard through %s at 300 dpi",
		async (template) => {
			const { svg } = renderCardSvg(card, { ...options, template });
			const png = await cardSvgToPng(svg);
			expect(await sharp(png).metadata()).toMatchObject({
				format: "png",
				width: Math.round((90 / 25.4) * 300),
				height: Math.round((54 / 25.4) * 300),
				density: 300,
			});
			const pixel = await sharp(png)
				.extract({ left: 0, top: 0, width: 1, height: 1 })
				.ensureAlpha()
				.raw()
				.toBuffer();
			expect([...pixel]).toEqual([255, 255, 255, 255]);
			expect(await decodeCodes(png)).toEqual([{ format: "QRCode", text: qrText }]);
		},
	);
	it.each([72, 600, 1200])("sizes a US card correctly at %i dpi", async (dpi) => {
		const { svg } = renderCardSvg(
			{ ...card, qrText: "" },
			{ ...options, widthMm: 88.9, heightMm: 50.8 },
		);
		const png = await cardSvgToPng(svg, dpi);
		expect(await sharp(png).metadata()).toMatchObject({
			width: Math.round(3.5 * dpi),
			height: 2 * dpi,
		});
	});
	it.each(["jpeg", "png", "webp"] as const)(
		"shows a %s portrait only inside the round clip",
		async (format) => {
			const image = await sharp({
				create: { width: 40, height: 55, channels: 3, background: "red" },
			})
				.toFormat(format)
				.toBuffer();
			const { svg } = renderCardSvg(
				{ ...card, photoDataUrl: `data:image/${format};base64,${image.toString("base64")}` },
				options,
			);
			const png = await cardSvgToPng(svg, 254);
			const pixel = async (left: number, top: number) => [
				...(await sharp(png)
					.extract({ left, top, width: 1, height: 1 })
					.removeAlpha()
					.raw()
					.toBuffer()),
			];
			const [red, green, blue] = await pixel(156, 99);
			expect(red).toBeGreaterThan(245);
			expect(green).toBeLessThan(10);
			expect(blue).toBeLessThan(10);
			expect(await pixel(93, 36)).toEqual([30, 58, 138]);
		},
	);
	it.each([71, 1201, Number.NaN, Infinity])("rejects %s dpi", async (dpi) => {
		await expect(cardSvgToPng("<svg/>", dpi)).rejects.toMatchObject({ code: "bad_request" });
	});
	it("reports invalid SVG", async () => {
		await expect(cardSvgToPng("<svg>")).rejects.toMatchObject({ code: "unsupported_media" });
	});
});
