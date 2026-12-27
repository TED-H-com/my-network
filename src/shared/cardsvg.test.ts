import { describe, expect, it } from "vitest";
import { bilingual } from "./bilingual.ts";
import {
	CARD_TEMPLATES,
	type CardSvgOptions,
	type DigitalCard,
	type DigitalCardContact,
	estimateTextWidth,
	qrPath,
	renderCardSvg,
} from "./cardsvg.ts";
import type { ContactKind } from "./vocab.ts";

function contact(
	kind: ContactKind,
	value: string,
	extension = "",
	valueLatin = "",
): DigitalCardContact {
	return { kind, label: "", value, extension, valueLatin };
}

const card: DigitalCard = {
	name: bilingual("王大明", "David Wang"),
	reading: "",
	organization: bilingual("範例科技股份有限公司", "Example Technology Co., Ltd."),
	department: bilingual("營運部", "Operations"),
	titles: [
		bilingual("協理", "Associate Vice President"),
		bilingual("董事", "Director"),
		bilingual("顧問", "Advisor"),
	],
	contacts: [
		contact("mobile", "+886 912 345 678", "123"),
		contact("phone", "+886 2 2345 6789", "456"),
		contact("email", "david.wang@example.com"),
		contact(
			"address",
			"台灣台北市信義區信義路五段7號89樓之1",
			"",
			"89F-1, No. 7, Sec. 5, Xinyi Rd., Xinyi Dist., Taipei City 110, Taiwan",
		),
		contact("website", "https://www.example.com"),
		{ ...contact("line", "david.wang"), label: "LINE" },
	],
	qrText: "BEGIN:VCARD\r\nVERSION:3.0\r\nFN:王大明\r\nEND:VCARD\r\n",
	photoDataUrl: null,
};
const options: CardSvgOptions = {
	template: "classic",
	script: "both",
	widthMm: 90,
	heightMm: 54,
	accent: "#1e3a8a",
	kindLabels: {
		mobile: "手機",
		phone: "電話",
		email: "Email",
		address: "地址",
		website: "Web",
		line: "Line ID",
	},
};

function checkMarkup(svg: string) {
	const open: string[] = [];
	let offset = 0;
	for (const tag of svg.matchAll(/<(\/?)(\w+)((?: [\w:-]+="[^"<]*")*)(\/?)>/gu)) {
		const gap = svg.slice(offset, tag.index);
		if (open.at(-1) !== "text") expect(gap).toBe("");
		expect(gap).not.toMatch(/<|&(?!(?:amp|lt|gt|quot|apos);)/u);
		const [, closing, name = "", , selfClosing] = tag;
		expect([
			"svg",
			"rect",
			"line",
			"path",
			"text",
			"tspan",
			"image",
			"g",
			"clipPath",
			"defs",
			"circle",
		]).toContain(name);
		if (closing) expect(open.pop()).toBe(name);
		else if (!selfClosing) open.push(name);
		offset = Number(tag.index) + tag[0].length;
	}
	expect(offset).toBe(svg.length);
	expect(open).toEqual([]);
}

function lines(svg: string) {
	return Array.from(
		svg.matchAll(/<text ([^>]+)>([^<]*)<\/text>/gu),
		([, attrs = "", text = ""]) => {
			const number = (attr: string) =>
				Number(attrs.match(new RegExp(`\\b${attr}="([^"]+)"`, "u"))?.[1]);
			const size = number("font-size");
			return {
				attrs,
				text,
				x: number("x"),
				y: number("y"),
				size,
				width: estimateTextWidth(text, size),
			};
		},
	);
}

describe("cards in two scripts", () => {
	it.each(CARD_TEMPLATES)("keeps the long sample within its %s text boxes", (template) => {
		const settings = { ...options, template };
		const result = renderCardSvg(card, settings);
		const { svg, overflow } = result;
		checkMarkup(svg);
		expect(renderCardSvg(card, settings)).toEqual(result);
		expect(svg).toContain('width="90mm" height="54mm" viewBox="0 0 900 540"');
		expect(svg).toContain('font-family="&apos;Noto Sans TC&apos;');
		expect(overflow).toEqual(template === "minimal" ? ["董事  Director", "顧問  Advisor"] : []);
		const rows = lines(svg);
		const name = rows.find((row) => row.text === "王大明");
		expect(name?.size).toBe(Math.max(...rows.map((r) => r.size)));
		expect(rows.find((row) => row.text === "David Wang")?.size).toBeLessThan(Number(name?.size));
		const shown = rows.map((row) => row.text).join(" ");
		expect(shown).toContain("手機 +886 912 345 678 #123");
		expect(shown).toContain("電話 +886 2 2345 6789 #456");
		expect(shown).toContain("協理  Associate Vice President");
		expect(shown).toContain("LINE david.wang");
		expect(shown).toContain("Taipei City 110, Taiwan");
		expect(shown).toContain("david.wang@example.com");
		expect(shown).toContain("https://www.example.com");
		const qr = Number(svg.match(/<g [^>]+><rect width="([\d.]+)"/u)?.[1]);
		expect(qr).toBeGreaterThanOrEqual(180);
		for (const { x, y, width, size, attrs } of rows) {
			let right = 866;
			if (template === "classic") right -= qr + 34 * 0.55;
			if (template === "modern") {
				if (x < 300) right = 300 - 34 + 34 / 3;
				else if (y >= 506 - qr) right -= qr + 34 / 3;
			}
			if (template === "minimal") {
				if (y <= 34 + Math.max(472 * 0.48, qr)) right -= qr + 17;
				else if (x < 450) right = 433;
			}
			expect(x).toBeGreaterThanOrEqual(0);
			expect(y - size).toBeGreaterThanOrEqual(0);
			expect(y).toBeLessThanOrEqual(506);
			expect(x + width).toBeLessThanOrEqual(right + 1e-6);
			if (width >= (right - x) * 0.97)
				expect(attrs).toMatch(/textLength="[\d.]+" lengthAdjust="spacingAndGlyphs"/u);
		}
	});
	it("escapes XML text, labels, font names and removes forbidden characters", () => {
		const { svg } = renderCardSvg(
			{
				...card,
				name: bilingual("<script>&\"'\u0001"),
				contacts: [{ ...contact("line", "A&B"), label: "</text>" }],
			},
			{ ...options, fontFamily: 'My Font" onload="throw' },
		);
		checkMarkup(svg);
		expect(svg).toContain("&lt;script&gt;&amp;&quot;&apos;");
		expect(svg).toContain("&lt;/text&gt; A&amp;B");
		expect(svg).not.toContain("\u0001");
		expect(svg).not.toContain('onload="');
	});
	it.each(["local", "latin", "both"] as const)("preserves single-valued fields in %s", (script) => {
		const { svg } = renderCardSvg(
			{
				...card,
				organization: bilingual("", "Only English"),
				department: bilingual("營運部"),
				contacts: [
					contact("address", "台北", "", "Taipei"),
					contact("address", "", "", "London"),
					contact("address", "高雄"),
					contact("email", ""),
				],
				titles: [bilingual("董事"), bilingual("", "Consultant")],
			},
			{ ...options, script },
		);
		for (const value of ["Only English", "營運部", "董事", "Consultant", "London", "高雄"])
			expect(svg).toContain(value);
		for (const value of ["王大明", "台北"]) expect(svg.includes(value)).toBe(script !== "latin");
		for (const value of ["David Wang", "Taipei"])
			expect(svg.includes(value)).toBe(script !== "local");
		expect(svg).not.toContain("Email");
	});
	it("allows a single name, omits blanks and leaves room for a reading", () => {
		const { svg, overflow } = renderCardSvg(
			{
				...card,
				qrText: "",
				name: bilingual("", "David Wang"),
				reading: "わん",
				titles: [],
				contacts: [],
			},
			{ ...options, script: "local" },
		);
		expect(svg).toContain("David Wang");
		expect(svg).toContain("わん");
		expect(svg).not.toContain("<path");
		expect(svg).not.toContain("></text>");
		expect(overflow).toEqual([]);
	});
	it("shrinks a single line near the edge, wraps titles at one shared size and reports the complete original on truncation", () => {
		const long = "專案".repeat(100);
		const { svg, overflow } = renderCardSvg(
			{
				...card,
				qrText: "",
				contacts: [],
				organization: bilingual("王".repeat(40)),
				department: bilingual(""),
				titles: [
					bilingual("董".repeat(40)),
					bilingual("Director ".repeat(12).trim()),
					bilingual(long),
				],
			},
			options,
		);
		expect(overflow).toEqual([long]);
		const rows = lines(svg);
		// An organisation name a little too long for the line is set smaller, on one line.
		const near = rows.find((r) => r.text === "王".repeat(40));
		expect(near?.size).toBeCloseTo(20.8);
		expect(near?.attrs).toContain('lengthAdjust="spacingAndGlyphs"');
		// Titles keep one size among themselves; a long one wraps instead of being set smaller.
		const titleRows = rows.filter((r) => /[董專]|Director/u.test(r.text));
		expect(new Set(titleRows.map((r) => r.size)).size).toBe(1);
		expect(
			rows
				.filter((r) => r.text.includes("董"))
				.map((r) => r.text)
				.join(""),
		).toBe("董".repeat(40));
		expect(rows.filter((r) => r.text.includes("董")).length).toBe(2);
		expect(
			rows
				.filter((r) => r.text.includes("Director"))
				.map((r) => r.text)
				.join(" "),
		).toBe("Director ".repeat(12).trim());
		expect(rows.filter((r) => r.text.includes("專"))).toHaveLength(2);
		expect(svg).toContain("…");
	});
	it("sets every line of a contact block in one size, wrapping the address", () => {
		const { svg, overflow } = renderCardSvg({ ...card, titles: [], qrText: "" }, options);
		expect(overflow).toEqual([]);
		const rows = lines(svg);
		const contactRows = rows.filter((r) => /手機|電話|Email|地址|Xinyi|Web|LINE/u.test(r.text));
		expect(contactRows.length).toBeGreaterThanOrEqual(7);
		expect(new Set(contactRows.map((r) => r.size)).size).toBe(1);
		// The address needed more than one line and lost nothing.
		const address = rows.filter((r) => /地址|Xinyi|Taiwan/u.test(r.text)).map((r) => r.text);
		expect(address.length).toBeGreaterThan(1);
		expect(address.join(" ").replaceAll(/\s+/gu, " ")).toBe(
			"地址 台灣台北市信義區信義路五段7號89樓之1 89F-1, No. 7, Sec. 5, Xinyi Rd., Xinyi Dist., Taipei City 110, Taiwan",
		);
	});
	it("keeps formatted phone numbers on one line and reports rows lost vertically", () => {
		const value = "+886 912 ".repeat(20).trim();
		const contacts = [
			contact("mobile", value),
			...Array.from({ length: 30 }, (_, i) => contact("line", `ID ${i}`)),
		];
		const { svg, overflow } = renderCardSvg({ ...card, contacts }, options);
		expect(lines(svg).filter((row) => row.text.includes("+886"))).toHaveLength(1);
		expect(overflow).toContain(`手機 ${value}`);
		expect(overflow).toContain("Line ID ID 29");
	});
	it.each([
		"https://example.com/x",
		"data:image/svg+xml;base64,AAAA",
		'data:image/png;base64,AA" onclick="bad',
		"data:text/html;base64,AAAA",
		"",
	])("rejects photo URL %s", (photoDataUrl) => {
		expect(() => renderCardSvg({ ...card, photoDataUrl }, options)).toThrowError(
			expect.objectContaining({ code: "bad_request" }),
		);
	});
	it.each(["red", "#abc", "#12345678", '#123456" onload="bad'])("rejects accent %s", (accent) => {
		expect(() => renderCardSvg(card, { ...options, accent })).toThrowError(
			expect.objectContaining({ code: "bad_request" }),
		);
	});
	it("uses tenths of a millimetre for fractional dimensions", () => {
		const { svg } = renderCardSvg(card, { ...options, widthMm: 88.9, heightMm: 50.8 });
		expect(svg).toContain('width="88.9mm" height="50.8mm" viewBox="0 0 889 508"');
	});
});

describe("QR encoding", () => {
	it("uses the supplied module pitch and origin and supports Q", () => {
		const code = qrPath("hello", 10, 20, 3, "Q");
		expect(code.modules).toBe(21);
		expect(code.d).toMatch(/^M10 20H31V23H10Z/u);
		expect(code.d).not.toEqual(qrPath("hello", 10, 20, 3).d);
	});
	it.each([
		[640, "M"],
		[700, "L"],
	] as const)("uses %s bytes with level %s and four quiet modules", (count, level) => {
		const text = "a".repeat(count);
		const { svg } = renderCardSvg({ ...card, qrText: text }, options);
		const { d, modules } = qrPath(text, 10, 10, 2.5, level);
		expect(svg).toContain(` d="${d}"`);
		expect(svg).toContain(
			`<rect width="${(modules + 8) * 2.5}" height="${(modules + 8) * 2.5}" fill="white"/>`,
		);
		if (level === "L") expect((qrPath(text, 0, 0, 1).modules + 8) * 2.5).toBeGreaterThan(270);
	});
	it.each([900, 8000])("reports when %i bytes cannot fit", (count) => {
		expect(() => renderCardSvg({ ...card, qrText: "a".repeat(count) }, options)).toThrowError(
			expect.objectContaining({
				code: "bad_request",
				message: expect.stringContaining("too long"),
				details: { reason: "qr_too_long" },
			}),
		);
	});
});

it("estimates CJK, full-width, kana, digits and Latin classes in em", () => {
	expect(estimateTextWidth("王Ａ，あア한", 10)).toBe(60);
	expect(estimateTextWidth("111", 10)).toBeCloseTo(17.4);
	expect(estimateTextWidth("WWW", 10)).toBeGreaterThan(estimateTextWidth("iii", 10));
	expect(estimateTextWidth(".", 10)).toBeLessThan(estimateTextWidth("A", 10));
	expect(estimateTextWidth("e\u0301", 20)).toBe(estimateTextWidth("e", 20));
	expect(estimateTextWidth("", 10)).toBe(0);
});

it("distinguishes invalid QR geometry, oversized content and insufficient card space", () => {
	expect(() => qrPath("Yu", 0, 0, 0)).toThrow("Invalid QR parameters");
	expect(() => qrPath("a".repeat(8000), 0, 0, 1)).toThrowError(
		expect.objectContaining({ details: { reason: "qr_too_long" } }),
	);
	expect(() => renderCardSvg(card, { ...options, heightMm: 35 })).toThrow("Card is too small");
});

it("uses dark initials on a light band and omits the monogram without an organisation", () => {
	const settings = { ...options, template: "modern", accent: "#fffacc" } as const;
	const data = {
		...card,
		organization: bilingual("", "Bay Grove"),
		qrText: "",
		contacts: [contact("telegram", "@bay")],
		titles: [],
	};
	const rows = lines(renderCardSvg(data, settings).svg);
	expect(rows.find((r) => r.text === "BG")?.attrs).toContain('fill="#0f172a"');
	expect(rows.map((r) => r.text)).toContain("@bay");
	const plain = lines(renderCardSvg({ ...data, organization: bilingual() }, settings).svg);
	expect(plain.map((r) => r.text)).toEqual(["王大明", "David Wang", "營運部  Operations", "@bay"]);
});

it("reserves room beside a minimal portrait without a QR code", () => {
	const photoDataUrl = "data:image/png;base64,iVBORw0KGgo=";
	const { svg } = renderCardSvg(
		{ ...card, photoDataUrl, qrText: "" },
		{ ...options, template: "minimal" },
	);
	checkMarkup(svg);
	expect(svg).toContain(`xlink:href="${photoDataUrl}"`);
	expect(svg).not.toContain("<path");
	expect(lines(svg).find((r) => r.text === "王大明")?.x).toBeGreaterThan(162);
});

it("reports unbreakable text and marks the last visible line of a wrapped name", () => {
	const name = "林".repeat(40);
	const data = {
		...card,
		name: bilingual(name),
		organization: bilingual(),
		department: bilingual(),
		titles: [],
		contacts: [],
		qrText: "",
	};
	const result = renderCardSvg(data, { ...options, heightMm: 7 });
	expect(result.overflow).toEqual([name]);
	expect(lines(result.svg).map((r) => r.text)).toEqual([expect.stringMatching(/^林+…$/u)]);
	const long = "W".repeat(60);
	const clipped = renderCardSvg({ ...data, name: bilingual("", long) }, options);
	expect(clipped.overflow).toEqual([long]);
	expect(lines(clipped.svg).map((r) => r.text)).toEqual([expect.stringMatching(/^W+…$/u)]);
});

it("omits a name when even an ellipsis cannot fit in the band", () => {
	const data = {
		...card,
		name: bilingual("林玉"),
		organization: bilingual(),
		department: bilingual(),
		titles: [],
		contacts: [],
		qrText: "",
	};
	const result = renderCardSvg(data, { ...options, template: "modern", widthMm: 10 });
	expect(result.overflow).toEqual(["林玉"]);
	expect(lines(result.svg)).toEqual([]);
});
