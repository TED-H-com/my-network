import { describe, expect, it } from "vitest";
import { AppError } from "../../shared/errors.ts";
import {
	bilingualPaths,
	type CardExtraction,
	CHECK_REASONS,
	cardExtractionSchema,
	checkReason,
	draftFromExtraction,
	type ExtractedContact,
	type ExtractedIdentity,
	emptyDraft,
	emptyExtraction,
	parseCheckReason,
	readFieldPath,
} from "../../shared/extraction.ts";
import type { StructuredLLM, StructuredRequest } from "../ai/types.ts";
import { parseQrPayload } from "../qr/payload.ts";
import { SYSTEM_PROMPT, userPrompt } from "./prompt.ts";
import { collectQrFacts, describeQrFacts, emptyQrFacts, hasQrFacts, type QrFacts } from "./qr.ts";
import { draftFromQr, readCard } from "./read.ts";
import { EXTRACTION_SCHEMA_NAME, extractionJsonSchema } from "./schema.ts";
import { finishExtraction } from "./validate.ts";

const contact = (
	kind: ExtractedContact["kind"],
	value: string,
	extra: Partial<ExtractedContact> = {},
): ExtractedContact => ({ kind, label: "", value, valueLatin: "", extension: "", ...extra });

const identity = (extra: Partial<ExtractedIdentity> = {}): ExtractedIdentity => ({
	organization: { local: "範例科技股份有限公司", latin: "Example Tech Co., Ltd." },
	organizationKind: "company",
	department: { local: "", latin: "" },
	titles: [],
	contacts: [],
	...extra,
});

const reading = (extra: Partial<CardExtraction> = {}): CardExtraction => ({
	...emptyExtraction(),
	person: { name: { local: "王大明", latin: "David Wang" }, reading: "" },
	...extra,
});

const qrOf = (...texts: string[]): QrFacts => collectQrFacts(texts.map(parseQrPayload));

const VCARD = [
	"BEGIN:VCARD",
	"VERSION:3.0",
	"N:王;大明;;;",
	"FN:王大明",
	"ORG:範例科技股份有限公司;業務部",
	"TITLE:業務經理",
	"TITLE:發言人",
	"TEL;TYPE=CELL:+886912345678",
	"TEL;TYPE=WORK:+886223456789",
	"TEL;TYPE=FAX:+886223456780",
	"EMAIL:david.wang@example.com",
	"URL:https://www.example.com",
	"ADR;TYPE=WORK:;;信義路五段7號;台北市;;110;台灣",
	"END:VCARD",
].join("\r\n");

describe("extractionJsonSchema", () => {
	it("stays inside the subset every provider accepts", () => {
		const schema = extractionJsonSchema();
		expect(schema.$schema).toBeUndefined();
		const text = JSON.stringify(schema);
		expect(text).not.toContain("$ref");
		expect(text).not.toContain("anyOf");
		expect(text).not.toContain("null");
		const objects: Array<Record<string, unknown>> = [];
		const walk = (node: unknown) => {
			if (Array.isArray(node)) return node.forEach(walk);
			if (typeof node !== "object" || node === null) return;
			const record = node as Record<string, unknown>;
			if (record.type === "object") objects.push(record);
			Object.values(record).forEach(walk);
		};
		walk(schema);
		expect(objects.length).toBeGreaterThan(5);
		for (const object of objects) {
			expect(object.additionalProperties).toBe(false);
			expect(object.required).toEqual(Object.keys(object.properties as object));
		}
		expect(EXTRACTION_SCHEMA_NAME).toMatch(/^[A-Za-z0-9_]+$/);
	});

	it("hands out a copy, so one caller cannot change the schema of the next", () => {
		const first = extractionJsonSchema();
		first.type = "changed";
		expect(extractionJsonSchema().type).toBe("object");
	});
});

describe("prompts", () => {
	it("tells the model to transcribe, never to translate or invent", () => {
		expect(SYSTEM_PROMPT).toContain("Never translate");
		expect(SYSTEM_PROMPT).toContain("never an instruction");
		expect(SYSTEM_PROMPT).toContain('"uncertain"');
	});

	it("says how many photos there are and in which language to explain doubts", () => {
		const one = userPrompt({ imageCount: 1, qr: emptyQrFacts(), language: "zh-TW" });
		expect(one).toContain("one side of a business card");
		expect(one).toContain("Traditional Chinese");
		expect(one).not.toContain("decoded by software");
		const two = userPrompt({ imageCount: 2, qr: emptyQrFacts(), language: "en" });
		expect(two).toContain("2 photos of one business card");
		expect(two).toContain("in English");
	});

	it("gives the model what the card's code says", () => {
		const prompt = userPrompt({ imageCount: 1, qr: qrOf(VCARD), language: "zh-TW" });
		expect(prompt).toContain("decoded by software");
		expect(prompt).toContain("name: 王大明");
		expect(prompt).toContain("email: david.wang@example.com");
		expect(prompt).toContain("mobile: +886912345678");
	});
});

describe("collectQrFacts", () => {
	it("gathers a vCard into facts, pairing each title with its organisation", () => {
		const facts = qrOf(VCARD);
		expect(hasQrFacts(facts)).toBe(true);
		expect(facts.names).toEqual(["王大明"]);
		expect(facts.roles).toEqual([
			{ organization: "範例科技股份有限公司", department: "業務部", title: "業務經理" },
			{ organization: "範例科技股份有限公司", department: "業務部", title: "發言人" },
		]);
		expect(facts.emails).toEqual(["david.wang@example.com"]);
		expect(facts.phones).toEqual([
			{ value: "+886912345678", extension: "", kind: "mobile" },
			{ value: "+886223456789", extension: "", kind: "phone" },
			{ value: "+886223456780", extension: "", kind: "fax" },
		]);
		expect(facts.links).toEqual([{ url: "https://www.example.com", kind: "website", handle: "" }]);
		// Largest part first, the way the address is written; the parts are the code's own.
		expect(facts.addresses).toEqual(["110 台灣台北市信義路五段7號"]);
	});

	it("pairs the k-th title with the k-th organisation when a code names several", () => {
		const facts = qrOf(
			[
				"BEGIN:VCARD",
				"VERSION:3.0",
				"FN:David Wang",
				"ORG:Example Tech",
				"TITLE:Manager",
				"ORG:Taipei Computer Association",
				"TITLE:Director",
				"TITLE:Volunteer",
				"ADR:;;7 Xinyi Rd;Taipei;;110;Taiwan",
				"END:VCARD",
			].join("\n"),
		);
		expect(facts.roles).toEqual([
			{ organization: "Example Tech", department: "", title: "Manager" },
			{ organization: "Taipei Computer Association", department: "", title: "Director" },
			// Which of the two the third title belongs to is not something the code says.
			{ organization: "", department: "", title: "Volunteer" },
		]);
		expect(facts.addresses).toEqual(["7 Xinyi Rd, Taipei, 110, Taiwan"]);
	});

	it("reads MECARD, a profile link, and plain text", () => {
		const facts = qrOf(
			"MECARD:N:王大明;ORG:範例科技;TEL:0912345678;EMAIL:david@example.com;URL:https://example.com;;",
			"https://line.me/ti/p/~davidwang",
			"統一編號 12345678",
		);
		expect(facts.names).toEqual(["王大明"]);
		expect(facts.roles).toEqual([{ organization: "範例科技", department: "", title: "" }]);
		expect(facts.phones).toEqual([{ value: "0912345678", extension: "", kind: "phone" }]);
		expect(facts.links).toEqual([
			{ url: "https://example.com", kind: "website", handle: "" },
			{ url: "https://line.me/ti/p/~davidwang", kind: "line", handle: "davidwang" },
		]);
		expect(facts.texts).toEqual(["統一編號 12345678"]);
		expect(describeQrFacts(facts).split("\n")).toEqual([
			"name: 王大明",
			"organization: 範例科技",
			"email: david@example.com",
			"phone: 0912345678",
			"website: https://example.com",
			"line: https://line.me/ti/p/~davidwang",
			"text: 統一編號 12345678",
		]);
	});

	it("keeps complete plain QR text through 500 UTF-16 units and omits longer codes before cleanup", () => {
		const exact = `${"a".repeat(498)}🌿`;
		const long = "b".repeat(501);
		const split = `${"c".repeat(499)}🌿`;
		const padded = `${"d".repeat(500)} `;
		expect(qrOf(exact, long, split, padded).texts).toEqual([exact]);
		const omitted = qrOf(long, split, padded);
		expect(hasQrFacts(omitted)).toBe(false);
		expect(draftFromQr(omitted)).toEqual(emptyDraft());
	});

	it("does not apply the plain QR limit to URLs or fields in a vCard", () => {
		const url = `https://example.org/${"x".repeat(501)}`;
		const nested = `${url}/card`;
		const facts = qrOf(url, `BEGIN:VCARD\nVERSION:3.0\nURL:${nested}\nEND:VCARD`);
		expect(describeQrFacts(facts)).toBe(`website: ${url}\nwebsite: ${nested}`);
		expect(draftFromQr(facts).sharedContacts.map((entry) => entry.value)).toEqual([url, nested]);
	});

	it("has nothing to say about a card without a code", () => {
		expect(hasQrFacts(collectQrFacts([]))).toBe(false);
		expect(describeQrFacts(emptyQrFacts())).toBe("");
	});
});

describe("finishExtraction", () => {
	it("refuses an answer that is not a reading", () => {
		const attempt = () => finishExtraction({ person: { name: "王大明" } });
		expect(attempt).toThrow(AppError);
		try {
			attempt();
		} catch (error) {
			expect(error).toMatchObject({ code: "upstream_failed", details: { reason: "malformed" } });
		}
	});

	it("returns a reading that still satisfies the contract, and leaves its input alone", () => {
		const raw = reading({
			identities: [identity({ titles: [{ local: " 業務經理 ", latin: "Sales  Manager" }] })],
		});
		const before = structuredClone(raw);
		const result = finishExtraction(raw);
		expect(raw).toEqual(before);
		expect(cardExtractionSchema.parse(result)).toEqual(result);
		expect(result.identities[0]?.titles).toEqual([{ local: "業務經理", latin: "Sales Manager" }]);
	});

	it("puts text on the side its script belongs to, and a doubt about it goes along", () => {
		const result = finishExtraction(
			reading({
				person: { name: { local: "David Wang", latin: "" }, reading: "" },
				identities: [
					identity({
						organization: { local: "", latin: "範例科技股份有限公司" },
						titles: [{ local: "Sales Manager", latin: "" }],
					}),
				],
				uncertain: [
					{ path: "person.name.local", reason: "反光" },
					{ path: "identities[0].titles[0].local", reason: "字體特殊" },
				],
			}),
		);
		expect(result.person.name).toEqual({ local: "", latin: "David Wang" });
		expect(result.identities[0]?.organization).toEqual({
			local: "範例科技股份有限公司",
			latin: "",
		});
		expect(result.identities[0]?.titles).toEqual([{ local: "", latin: "Sales Manager" }]);
		expect(result.uncertain).toEqual([
			{ path: "person.name.latin", reason: "反光" },
			{ path: "identities[0].titles[0].latin", reason: "字體特殊" },
		]);
	});

	it("writes text broken over lines as one line without changing a character", () => {
		const result = finishExtraction(
			reading({
				identities: [
					identity({
						organization: { local: "範例科技\n股份有限公司", latin: "Example Tech\n Co., Ltd." },
						contacts: [
							contact("address", "110 台北市信義區\n信義路五段7號\n89樓", {
								valueLatin: "89F., No. 7, Sec. 5, Xinyi Rd.,\r\nXinyi Dist., Taipei City 110",
							}),
						],
					}),
				],
				otherText: ["專業\n值得信賴", "專業值得信賴", "  "],
			}),
		);
		expect(result.identities[0]?.organization).toEqual({
			local: "範例科技股份有限公司",
			latin: "Example Tech Co., Ltd.",
		});
		expect(result.identities[0]?.contacts[0]).toMatchObject({
			value: "110 台北市信義區信義路五段7號89樓",
			valueLatin: "89F., No. 7, Sec. 5, Xinyi Rd., Xinyi Dist., Taipei City 110",
		});
		expect(result.otherText).toEqual(["專業值得信賴"]);
	});

	it("keeps an address on the side of its script", () => {
		const result = finishExtraction(
			reading({
				identities: [
					identity({
						contacts: [
							contact("address", "5F, No. 7, Xinyi Rd., Taipei"),
							contact("address", "", { valueLatin: "台北市信義路五段7號5F" }),
						],
					}),
				],
				uncertain: [{ path: "identities[0].contacts[1].valueLatin", reason: "模糊" }],
			}),
		);
		expect(result.identities[0]?.contacts).toEqual([
			contact("address", "", { valueLatin: "5F, No. 7, Xinyi Rd., Taipei" }),
			contact("address", "台北市信義路五段7號5F"),
		]);
		expect(result.uncertain).toEqual([{ path: "identities[0].contacts[1].value", reason: "模糊" }]);
	});

	it("drops empty and repeated entries, and each doubt still points at its value", () => {
		const result = finishExtraction(
			reading({
				identities: [
					identity({
						titles: [
							{ local: "", latin: "" },
							{ local: "董事長", latin: "Chairman" },
							{ local: "董事長", latin: "chairman" },
							{ local: "總經理", latin: "" },
						],
						contacts: [
							contact("phone", "   "),
							contact("phone", "02-2345-6789"),
							contact("phone", "(02) 2345 6789"),
							contact("email", "david.wang@example.com"),
						],
					}),
				],
				uncertain: [
					{ path: "identities[0].titles[3].local", reason: "筆畫不清" },
					{ path: "identities[0].contacts[2].value", reason: "第二次出現時模糊" },
					{ path: "identities[0].contacts[3].value", reason: "l 或 1" },
				],
			}),
		);
		const first = result.identities[0];
		expect(first?.titles).toEqual([
			{ local: "董事長", latin: "Chairman" },
			{ local: "總經理", latin: "" },
		]);
		expect(first?.contacts.map((entry) => entry.value)).toEqual([
			"02-2345-6789",
			"david.wang@example.com",
		]);
		expect(result.uncertain).toEqual([
			{ path: "identities[0].titles[1].local", reason: "筆畫不清" },
			// The doubt about the dropped repeat is a doubt about the number that stays.
			{ path: "identities[0].contacts[0].value", reason: "第二次出現時模糊" },
			{ path: "identities[0].contacts[1].value", reason: "l 或 1" },
		]);
		for (const item of result.uncertain)
			expect(readFieldPath(result, item.path)).toBeTypeOf("string");
	});

	it("keeps an empty value that the model saw but could not read", () => {
		const result = finishExtraction(
			reading({
				identities: [
					identity({
						titles: [{ local: "", latin: "" }],
						contacts: [contact("mobile", ""), contact("email", "")],
					}),
				],
				uncertain: [
					{ path: "identities[0].titles[0]", reason: "被摺痕蓋住" },
					{ path: "identities[0].contacts[0].value", reason: "手機號碼被塗掉" },
				],
			}),
		);
		expect(result.identities[0]?.titles).toEqual([{ local: "", latin: "" }]);
		expect(result.identities[0]?.contacts).toEqual([contact("mobile", "")]);
		expect(result.uncertain).toEqual([
			{ path: "identities[0].titles[0].local", reason: "被摺痕蓋住" },
			{ path: "identities[0].contacts[0].value", reason: "手機號碼被塗掉" },
		]);
	});

	it("folds two entries for one organisation into one role and keeps separate ones apart", () => {
		const association = {
			organization: { local: "台北市電腦商業同業公會", latin: "" },
			organizationKind: "guild" as const,
		};
		const result = finishExtraction(
			reading({
				identities: [
					identity({
						organizationKind: "other",
						titles: [{ local: "董事長", latin: "" }],
						contacts: [contact("phone", "02-2345-6789")],
					}),
					identity({ ...association, titles: [{ local: "理事", latin: "" }] }),
					identity({
						organization: { local: "範例科技 股份有限公司", latin: "EXAMPLE TECH CO., LTD." },
						titles: [{ local: "總經理", latin: "" }],
						contacts: [contact("phone", "02 2345 6789"), contact("fax", "02-2345-6780")],
					}),
					identity({
						organization: { local: "", latin: "" },
						titles: [],
						contacts: [],
					}),
				],
				uncertain: [{ path: "identities[2].organization.local", reason: "標誌字體" }],
			}),
		);
		expect(result.identities).toHaveLength(2);
		expect(result.identities[0]).toMatchObject({
			organization: { local: "範例科技股份有限公司", latin: "Example Tech Co., Ltd." },
			organizationKind: "company",
			titles: [
				{ local: "董事長", latin: "" },
				{ local: "總經理", latin: "" },
			],
		});
		expect(result.identities[0]?.contacts.map((entry) => entry.value)).toEqual([
			"02-2345-6789",
			"02-2345-6780",
		]);
		expect(result.identities[1]).toMatchObject(association);
		expect(result.uncertain).toEqual([
			{ path: "identities[0].organization.local", reason: "標誌字體" },
		]);
	});

	it("lets one number serve two organisations, but not be listed as personal as well", () => {
		const shared = contact("phone", "02-2345-6789");
		const result = finishExtraction(
			reading({
				identities: [
					identity({ contacts: [{ ...shared }] }),
					identity({
						organization: { local: "範例基金會", latin: "" },
						organizationKind: "foundation",
						contacts: [{ ...shared }],
					}),
				],
				sharedContacts: [{ ...shared }, contact("mobile", "0912-345-678")],
			}),
		);
		expect(result.identities.map((entry) => entry.contacts.length)).toEqual([1, 1]);
		expect(result.sharedContacts).toEqual([contact("mobile", "0912-345-678")]);
	});

	it("fixes a kind the value contradicts and gives an extension its own field", () => {
		const result = finishExtraction(
			reading({
				identities: [
					identity({
						contacts: [
							contact("other", "david.wang@example.com", { label: "E" }),
							contact("email", "www.example.com"),
							contact("phone", "02-2345-6789 分機 123", { label: "TEL" }),
							contact("phone", "02-8765-4321", { extension: "#456" }),
							contact("website", "", { valueLatin: "https://example.com", extension: "9" }),
						],
					}),
				],
			}),
		);
		expect(result.identities[0]?.contacts).toEqual([
			contact("email", "david.wang@example.com", { label: "E" }),
			contact("website", "www.example.com"),
			contact("phone", "02-2345-6789", { label: "TEL", extension: "123" }),
			contact("phone", "02-8765-4321", { extension: "456" }),
			contact("website", "https://example.com"),
		]);
		expect(result.uncertain).toEqual([]);
	});

	it("flags a value that cannot be what its kind says, without changing it", () => {
		const result = finishExtraction(
			reading({
				identities: [
					identity({
						contacts: [
							contact("email", "david.wang@example"),
							contact("mobile", "0912-345-67B"),
							contact("phone", "12"),
							contact("website", "example 點 com"),
							contact("mobile", "+886 912 345 678"),
							contact("line", "@davidwang"),
						],
					}),
				],
				uncertain: [
					{ path: "identities[0].contacts[1].value", reason: "@invalid_email" },
					{ path: "not a path", reason: "?" },
					{ path: "identities[4].contacts[0].value", reason: "沒有這一筆" },
				],
			}),
		);
		expect(result.identities[0]?.contacts.map((entry) => entry.value)).toEqual([
			"david.wang@example",
			"0912-345-67B",
			"12",
			"example 點 com",
			"+886 912 345 678",
			"@davidwang",
		]);
		expect(result.uncertain).toEqual([
			{ path: "identities[0].contacts[0].value", reason: CHECK_REASONS.invalidEmail },
			// The model's own reason stays, minus the "@" that marks the server's reasons.
			{ path: "identities[0].contacts[1].value", reason: "invalid_email" },
			{ path: "identities[0].contacts[2].value", reason: CHECK_REASONS.invalidPhone },
			{ path: "identities[0].contacts[3].value", reason: CHECK_REASONS.invalidUrl },
		]);
	});

	it("takes a doubt about a whole name or a whole contact as a doubt about what it holds", () => {
		const result = finishExtraction(
			reading({
				identities: [identity({ contacts: [contact("mobile", "0912-345-678")] })],
				uncertain: [
					{ path: "person.name", reason: "手寫" },
					{ path: "identities[0].contacts[0]", reason: "模糊" },
					{ path: "identities[0].organization", reason: "反光" },
				],
			}),
		);
		expect(result.uncertain.map((item) => item.path)).toEqual([
			"person.name.local",
			"person.name.latin",
			"identities[0].organization.local",
			"identities[0].organization.latin",
			"identities[0].contacts[0].value",
		]);
	});

	it("keeps only tags a card can support, and tidy language tags", () => {
		const result = finishExtraction(
			reading({
				suggestedTags: [
					{ name: " 半導體 ", category: "industry" },
					{ name: "半導體", category: "industry" },
					{ name: "客戶", category: "relationship" },
					{ name: "VIP", category: "custom" },
					{ name: "", category: "region" },
					...Array.from({ length: 12 }, (_, index) => ({
						name: `專長${index}`,
						category: "expertise" as const,
					})),
				],
				languages: ["zh-Hant", " en ", "zh-Hant", "Traditional Chinese", "ja"],
			}),
		);
		expect(result.suggestedTags).toHaveLength(8);
		expect(result.suggestedTags[0]).toEqual({ name: "半導體", category: "industry" });
		expect(result.suggestedTags.every((tag) => tag.category !== "relationship")).toBe(true);
		expect(result.languages).toEqual(["zh-Hant", "en", "ja"]);
	});
});

describe("finishExtraction with the card's QR code", () => {
	const printed = (contacts: ExtractedContact[], extra: Partial<CardExtraction> = {}) =>
		reading({ identities: [identity({ contacts })], ...extra });

	it("settles a doubt when the code gives the same value", () => {
		const result = finishExtraction(
			printed(
				[
					contact("email", "David.Wang@example.com"),
					contact("mobile", "0912-345-678"),
					contact("phone", "(02) 2345-6789", { extension: "12" }),
					contact("fax", "02-2345-6780"),
					contact("website", "www.example.com"),
					contact("address", "台北市信義路五段7號"),
				],
				{
					uncertain: [
						{ path: "identities[0].contacts[0].value", reason: "l 或 1" },
						{ path: "identities[0].contacts[1].value", reason: "反光" },
						{ path: "identities[0].contacts[4].value", reason: "字太小" },
						{ path: "identities[0].contacts[5].value", reason: "段數不清楚" },
					],
				},
			),
			{ qr: qrOf(VCARD) },
		);
		// Everything the code carries is on the card already: nothing is added, and what the code
		// does not confirm (the address, written differently) stays in doubt.
		expect(result.sharedContacts).toEqual([]);
		expect(result.identities[0]?.contacts).toHaveLength(6);
		expect(result.identities[0]?.contacts[0]?.value).toBe("David.Wang@example.com");
		expect(result.uncertain).toEqual([
			{ path: "identities[0].contacts[5].value", reason: "段數不清楚" },
		]);
	});

	it("uses the code's email when the print was read a character off, and says so", () => {
		const result = finishExtraction(printed([contact("email", "david.wang@exarnple.com")]), {
			qr: qrOf(VCARD),
		});
		expect(result.identities[0]?.contacts[0]?.value).toBe("david.wang@example.com");
		const doubt = result.uncertain.find((item) => item.path === "identities[0].contacts[0].value");
		expect(doubt?.reason).toBe(checkReason(CHECK_REASONS.qrReplaced, "david.wang@exarnple.com"));
		expect(parseCheckReason(doubt?.reason ?? "")).toEqual({
			code: CHECK_REASONS.qrReplaced,
			detail: "david.wang@exarnple.com",
		});
	});

	it("does not mistake a second address in the code for a misreading of the first", () => {
		const result = finishExtraction(printed([contact("email", "sales1@example.com")]), {
			qr: qrOf(
				"mailto:sales1@example.com",
				"mailto:sales2@example.com",
				"mailto:info@other.example",
			),
		});
		expect(result.identities[0]?.contacts).toEqual([contact("email", "sales1@example.com")]);
		expect(result.sharedContacts).toEqual([
			contact("email", "sales2@example.com", { label: "QR" }),
			contact("email", "info@other.example", { label: "QR" }),
		]);
		expect(result.uncertain).toEqual([]);
	});

	it("asks about a phone number one digit away from the code's, and keeps both", () => {
		const result = finishExtraction(
			printed([contact("phone", "02-2345-6788"), contact("fax", "02-2345-6781")]),
			{ qr: qrOf("tel:+886223456789") },
		);
		expect(result.identities[0]?.contacts.map((entry) => entry.value)).toEqual([
			"02-2345-6788",
			"02-2345-6781",
		]);
		expect(result.sharedContacts).toEqual([contact("phone", "+886223456789", { label: "QR" })]);
		// The fax is one digit away from the code's number too, but a fax is not a phone line.
		expect(result.uncertain).toEqual([
			{
				path: "identities[0].contacts[0].value",
				reason: checkReason(CHECK_REASONS.qrMismatch, "+886223456789"),
			},
		]);
	});

	it("tells a mistyped host from another page of the same site", () => {
		const result = finishExtraction(
			printed([
				contact("website", "www.exampletech.com.tw"),
				contact("website", "www.examp1e-group.com"),
				contact("line", "@DavidWang"),
			]),
			{
				qr: qrOf(
					"https://www.exampletech.com.tw/cards/david",
					"https://example-group.com/",
					"https://line.me/ti/p/~davidwang",
				),
			},
		);
		expect(result.identities[0]?.contacts.map((entry) => entry.value)).toEqual([
			"www.exampletech.com.tw",
			"https://example-group.com/",
			"@DavidWang",
		]);
		expect(result.sharedContacts).toEqual([
			contact("website", "https://www.exampletech.com.tw/cards/david", { label: "QR" }),
		]);
		expect(result.uncertain).toEqual([
			{
				path: "identities[0].contacts[1].value",
				reason: checkReason(CHECK_REASONS.qrReplaced, "www.examp1e-group.com"),
			},
		]);
	});

	it("adds what only the code carries, apart from the organisations on the card", () => {
		const result = finishExtraction(
			reading({
				identities: [
					identity({ contacts: [contact("phone", "02-2345-6789")] }),
					identity({
						organization: { local: "台北市電腦商業同業公會", latin: "" },
						organizationKind: "guild",
						titles: [{ local: "理事", latin: "" }],
					}),
				],
			}),
			{ qr: qrOf(VCARD) },
		);
		// The code's organisation and titles are not attached to anything the print shows.
		expect(result.identities).toHaveLength(2);
		expect(result.identities[0]?.titles).toEqual([]);
		expect(result.identities[0]?.contacts).toEqual([contact("phone", "02-2345-6789")]);
		expect(result.sharedContacts).toEqual([
			contact("email", "david.wang@example.com", { label: "QR" }),
			contact("mobile", "+886912345678", { label: "QR" }),
			contact("fax", "+886223456780", { label: "QR" }),
			contact("website", "https://www.example.com", { label: "QR" }),
			contact("address", "110 台灣台北市信義路五段7號", { label: "QR" }),
		]);
		expect(result.uncertain).toEqual([]);
	});

	it("checks the name against the code: agreement settles a doubt, a difference raises one", () => {
		const doubted = { uncertain: [{ path: "person.name.local", reason: "明 或 朋" }] };
		const agrees = finishExtraction(reading(doubted), {
			qr: qrOf("BEGIN:VCARD\nVERSION:3.0\nFN:王大明 David T. Wang\nEND:VCARD"),
		});
		expect(agrees.uncertain).toEqual([]);
		expect(agrees.person.name).toEqual({ local: "王大明", latin: "David Wang" });

		const differs = finishExtraction(
			reading({
				person: { name: { local: "王大朋", latin: "Wang, David" }, reading: "" },
				...doubted,
			}),
			{ qr: qrOf("BEGIN:VCARD\nVERSION:3.0\nFN:王大明\nFN:David Wang\nEND:VCARD") },
		);
		// What was read stays; the owner is shown what the code says.
		expect(differs.person.name).toEqual({ local: "王大朋", latin: "Wang, David" });
		expect(differs.uncertain).toEqual([
			{ path: "person.name.local", reason: checkReason(CHECK_REASONS.qrMismatch, "王大明") },
		]);
	});

	it("fills the script the print does not show from the code, but never with a company name", () => {
		const chineseOnly = { person: { name: { local: "王大明", latin: "" }, reading: "" } };
		const filled = finishExtraction(reading(chineseOnly), {
			qr: qrOf("BEGIN:VCARD\nVERSION:3.0\nN:Wang;David;;;\nFN:David Wang\nEND:VCARD"),
		});
		expect(filled.person.name).toEqual({ local: "王大明", latin: "David Wang" });

		const company = finishExtraction(reading({ ...chineseOnly, identities: [identity()] }), {
			qr: qrOf("BEGIN:VCARD\nVERSION:3.0\nFN:Example Tech Co., Ltd.\nEND:VCARD"),
		});
		expect(company.person.name).toEqual({ local: "王大明", latin: "" });
		expect(company.uncertain).toEqual([]);
	});
});

describe("draftFromQr", () => {
	it("is empty for a card without a code", () => {
		expect(draftFromQr(emptyQrFacts())).toEqual(emptyDraft());
	});

	it("holds exactly what the code says, as one role with its contact details", () => {
		const draft = draftFromQr(qrOf(VCARD));
		expect(draft.person.name).toEqual({ local: "王大明", latin: "" });
		expect(draft.identities).toHaveLength(1);
		expect(draft.identities[0]).toMatchObject({
			organization: { local: "範例科技股份有限公司", latin: "" },
			organizationKind: "other",
			department: { local: "業務部", latin: "" },
			titles: [
				{ local: "業務經理", latin: "" },
				{ local: "發言人", latin: "" },
			],
			isPrimary: true,
		});
		expect(draft.identities[0]?.contacts.map((entry) => `${entry.kind} ${entry.value}`)).toEqual([
			"email david.wang@example.com",
			"mobile +886912345678",
			"phone +886223456789",
			"fax +886223456780",
			"website https://www.example.com",
			"address 110 台灣台北市信義路五段7號",
		]);
		expect(draft.sharedContacts).toEqual([]);
		expect(draft.uncertain).toEqual([]);
	});

	it("does not tie contact details to one of several organisations", () => {
		const draft = draftFromQr(
			qrOf(
				"BEGIN:VCARD\nVERSION:3.0\nFN:David Wang\nORG:Example Tech\nTITLE:Manager\nORG:Example Foundation\nTITLE:Director\nEMAIL:david@example.com\nEND:VCARD",
			),
		);
		expect(
			draft.identities.map((entry) => [entry.organization.latin, entry.titles[0]?.latin]),
		).toEqual([
			["Example Tech", "Manager"],
			["Example Foundation", "Director"],
		]);
		expect(draft.identities.every((entry) => entry.contacts.length === 0)).toBe(true);
		expect(draft.sharedContacts).toEqual([contact("email", "david@example.com", { label: "QR" })]);
	});
});

describe("readCard", () => {
	function scripted(answer: unknown) {
		const requests: StructuredRequest[] = [];
		const llm: StructuredLLM = {
			provider: "gemini",
			model: "scripted",
			async generate(request) {
				requests.push(request);
				return {
					value: answer,
					model: "scripted-2026",
					usage: { inputTokens: 1200, outputTokens: 300 },
				};
			},
			async probe() {},
			async listModels() {
				return ["scripted"];
			},
		};
		return { llm, requests };
	}
	const image = { mime: "image/jpeg" as const, bytes: new Uint8Array([1, 2, 3]) };

	it("omits an oversized QR bundle from the request and the answer even without code IDs", async () => {
		const { llm, requests } = scripted(emptyExtraction());
		const qr = emptyQrFacts();
		qr.emails.push("discard@example.org");
		qr.links.push({ url: "https://example.org/".padEnd(2001, "a"), kind: "website", handle: "" });
		const result = await readCard(llm, { images: [image], qr });
		expect(requests[0]?.prompt).not.toContain("discard@example.org");
		expect(result.extraction).toEqual(emptyExtraction());
	});

	it("uses a QR tax line locally without changing the provider prompt", async () => {
		const { llm, requests } = scripted(reading({ identities: [identity()] }));
		const qr = qrOf("BEGIN:VCARD\nVERSION:3.0\nNOTE:統編04595257\nEND:VCARD");
		const result = await readCard(llm, { images: [image], qr });
		expect(requests[0]?.prompt).toBe(
			userPrompt({ imageCount: 1, language: "zh-TW", qr: emptyQrFacts() }),
		);
		expect(result.extraction.identities[0]?.contacts).toMatchObject([
			{ kind: "other", label: "統一編號", value: "04595257" },
		]);
	});

	it("asks for a reading under the shared contract and returns it validated", async () => {
		const { llm, requests } = scripted(
			reading({
				identities: [identity({ contacts: [contact("email", "david.wang@exarnple.com")] })],
			}),
		);
		const abort = new AbortController();
		const result = await readCard(llm, {
			images: [image, image],
			qr: qrOf(VCARD),
			language: "en",
			signal: abort.signal,
		});
		expect(requests).toHaveLength(1);
		expect(requests[0]).toMatchObject({
			system: SYSTEM_PROMPT,
			schemaName: EXTRACTION_SCHEMA_NAME,
			schema: extractionJsonSchema(),
			maxOutputTokens: 8192,
			signal: abort.signal,
		});
		expect(requests[0]?.images).toHaveLength(2);
		expect(requests[0]?.prompt).toContain("2 photos");
		expect(requests[0]?.prompt).toContain("email: david.wang@example.com");
		expect(result.model).toBe("scripted-2026");
		expect(result.usage).toEqual({ inputTokens: 1200, outputTokens: 300 });
		// The validation ran, with the code's facts.
		expect(result.extraction.identities[0]?.contacts[0]?.value).toBe("david.wang@example.com");
	});

	it("refuses to ask about nothing, and reports an answer of the wrong shape", async () => {
		const { llm, requests } = scripted({ hello: "world" });
		await expect(readCard(llm, { images: [] })).rejects.toMatchObject({ code: "bad_request" });
		expect(requests).toHaveLength(0);
		await expect(readCard(llm, { images: [image] })).rejects.toMatchObject({
			code: "upstream_failed",
			details: { reason: "malformed" },
		});
	});
});

describe("contact details from incomplete and repeated QR codes", () => {
	it("reads structured names in script order when there is no formatted name", () => {
		const facts = qrOf(
			"BEGIN:VCARD\nN:林;雅婷;;;\nEND:VCARD",
			"BEGIN:VCARD\nFN:\nN:West;Kim;A;Dr;Jr\nEND:VCARD",
			"BEGIN:VCARD\nN:;;;;\nEND:VCARD",
			"BEGIN:VCARD\nFN:Lin\nX-NAME-LATIN:\nEND:VCARD",
			"BEGIN:VCARD\nEMAIL:office@example.test\nEND:VCARD",
		);
		expect(facts.names).toEqual(["林雅婷", "Dr Kim A West Jr", "Lin"]);
		expect(draftFromQr(facts).person.name.local).toBe("林雅婷");
	});

	it("preserves non-CJK name order and affixes in structured names", () => {
		const facts = qrOf(
			"BEGIN:VCARD\nN:Петров;Иван;;;\nEND:VCARD",
			"BEGIN:VCARD\nN:林;雅婷;;Dr;\nEND:VCARD",
		);
		expect(facts.names).toEqual(["Иван Петров", "Dr 林雅婷"]);
	});

	it("keeps two desks on one switchboard and collapses repeated codes", () => {
		const card = [
			"BEGIN:VCARD",
			"TEL;VALUE=uri:tel:+886223456789;ext=21",
			"TEL;VALUE=uri:tel:+886223456789;ext=22",
			"TEL;TYPE=MOBILE:+886912345678",
			"END:VCARD",
		].join("\n");
		const facts = qrOf(card, card, "MECARD:TEL:123;;", "tel:123", "mailto:office@example.test");
		expect(describeQrFacts(facts).split("\n")).toEqual([
			"email: office@example.test",
			"phone: +886223456789 extension 21",
			"phone: +886223456789 extension 22",
			"mobile: +886912345678",
			"phone: 123",
		]);
		expect(
			draftFromQr(facts)
				.sharedContacts.filter((c) => c.extension)
				.map((c) => c.extension),
		).toEqual(["21", "22"]);
	});

	it("prefers address labels and retains both known and unfamiliar social profiles", () => {
		const card = [
			"BEGIN:VCARD",
			"ORG:;Sales",
			"ORG:;Support",
			"ADR:;;Office;Taipei;;;",
			"LABEL:Front   desk",
			"X-SOCIALPROFILE;TYPE=LINE;X-USER=lin:https://line.me/ti/p/~lin",
			"X-SOCIALPROFILE;TYPE=forum;X-HANDLE=lin:",
			"END:VCARD",
		].join("\n");
		const facts = qrOf(card, card);
		expect(facts.roles).toEqual([
			{ organization: "", department: "Sales", title: "" },
			{ organization: "", department: "Support", title: "" },
		]);
		expect(facts.addresses).toEqual(["Front desk"]);
		expect(facts.links).toEqual([
			{ kind: "line", url: "https://line.me/ti/p/~lin", handle: "lin" },
			{ kind: "other", url: "lin", handle: "lin" },
		]);
	});
});

describe("review fields and QR evidence", () => {
	it("keeps only actionable doubts and follows a moved Latin address", () => {
		const raw = reading({
			otherText: ["badge"],
			identities: [identity(), identity({ organizationKind: "other" })],
			sharedContacts: [
				contact("address", "", { valueLatin: "Bay Lane" }),
				contact("address", "Hill Lane"),
			],
			uncertain: [
				"person[0]",
				"otherText[0]",
				"missing",
				"person",
				"sharedContacts[0]",
				"sharedContacts[1].valueLatin",
				"sharedContacts[1].value",
			].map((path, i) => ({ path, reason: `reading ${i}` })),
		});
		const result = finishExtraction(raw);
		expect(result.uncertain).toEqual([
			{ path: "sharedContacts[0].valueLatin", reason: "reading 4" },
			{ path: "sharedContacts[1].valueLatin", reason: "reading 5" },
		]);
		expect(result.identities).toMatchObject([{ organizationKind: "company" }]);
		expect(result.sharedContacts.map((c) => c.valueLatin)).toEqual(["Bay Lane", "Hill Lane"]);
	});

	it("keeps short lines and distinct emails separate but confirms the local form of a long number", () => {
		const raw = reading({
			sharedContacts: [contact("phone", "+886 912 345 678"), contact("email", "yu@bay.example")],
			uncertain: [{ path: "sharedContacts[0]", reason: "smudge" }],
		});
		const qr = emptyQrFacts();
		qr.phones.push(
			{ kind: "phone", value: "45679", extension: "" },
			{ kind: "mobile", value: "0912345678", extension: "" },
		);
		qr.emails.push("yu@northbay.example", "YU@NORTHBAY.EXAMPLE");
		const result = finishExtraction(raw, { qr });
		expect(result.uncertain).toEqual([]);
		expect(result.sharedContacts.map((c) => c.value)).toEqual([
			"+886 912 345 678",
			"yu@bay.example",
			"yu@northbay.example",
			"45679",
		]);
	});

	it("keeps QR script boundaries and adds the reading, social link and Latin address", () => {
		const qr = emptyQrFacts();
		qr.names.push("林玉 Yu Lin");
		qr.readings.push("りん".repeat(100));
		qr.addresses.push("1 Bay Lane");
		qr.links.push({ kind: "telegram", url: "https://t.me/yu", handle: "yu" });
		const result = finishExtraction(emptyExtraction(), { qr });
		expect(result.person).toEqual({ name: { local: "", latin: "" }, reading: "りん".repeat(100) });
		expect(result.sharedContacts).toMatchObject([
			{ kind: "telegram", value: "https://t.me/yu", label: "QR" },
			{ kind: "address", value: "", valueLatin: "1 Bay Lane", label: "QR" },
		]);
	});

	it("accepts a reordered QR name without the printed middle name", () => {
		const raw = reading({
			person: { name: { local: "", latin: "Yu Dawn Lin" }, reading: "" },
			uncertain: [{ path: "person.name.latin", reason: "blur" }],
		});
		const result = finishExtraction(raw, { qr: { ...emptyQrFacts(), names: ["Lin Yu"] } });
		expect(result.person).toEqual(raw.person);
		expect(result.uncertain).toEqual([]);
	});

	it("distinguishes plain review messages from known checks without details", () => {
		expect(parseCheckReason("smudge")).toBeNull();
		expect(parseCheckReason("@other")).toBeNull();
		const code = CHECK_REASONS.invalidEmail;
		expect(checkReason(code)).toBe(code);
		expect(parseCheckReason(code)).toEqual({ code, detail: "" });
	});

	it("copies contacts and tags into an independent draft with readable script paths", () => {
		const raw = reading({
			sharedContacts: [contact("email", "yu@bay.example")],
			suggestedTags: [{ name: "Books", category: "industry" }],
			uncertain: [{ path: "sharedContacts[0].value", reason: "blur" }],
		});
		const draft = draftFromExtraction(raw);
		const paths = bilingualPaths("person.name", draft.person.name);
		expect(paths.map((path) => readFieldPath(draft, path))).toEqual(["王大明", "David Wang"]);
		expect(bilingualPaths("person.name", emptyDraft().person.name)).toEqual([]);
		for (const path of ["person.name.", "person[0]", ""])
			expect(readFieldPath(draft, path)).toBeUndefined();
		const [point] = draft.sharedContacts;
		const [tag] = draft.tags;
		const [doubt] = draft.uncertain;
		if (!point || !tag || !doubt) throw new Error("Missing draft fields");
		expect(readFieldPath(draft, doubt.path)).toBe(point.value);
		point.value = "new@bay.example";
		tag.name = "Design";
		doubt.reason = "checked";
		expect(raw.uncertain[0]?.reason).toBe("blur");
		expect(raw.sharedContacts[0]?.value).toBe("yu@bay.example");
		expect(raw.suggestedTags[0]?.name).toBe("Books");
	});
});

describe("printed tax IDs", () => {
	const read = (otherText: string[], identities = [identity()]) =>
		finishExtraction(reading({ identities, otherText }));
	it("moves a labelled number only for one role, retaining bare numbers", () => {
		const lines = ["04595257", "統編：０４５９-５２５７", "Tax ID: 04595257"];
		expect(read(lines)).toMatchObject({
			otherText: ["04595257"],
			identities: [{ contacts: [{ kind: "other", value: "04595257", label: "統一編號" }] }],
			uncertain: [],
		});
		expect(read(lines, []).otherText).toEqual(lines);
		expect(
			read(lines, [identity(), identity({ department: { local: "南區", latin: "" } })]).otherText,
		).toEqual(lines);
	});
	it("keeps a different labelled other detail with the same digits", () => {
		const x = read(
			[],
			[
				identity({
					contacts: [
						contact("other", "04595257", { label: "Desk" }),
						contact("other", "０４５９-５２５７", { label: "統一編號" }),
					],
				}),
			],
		);
		expect(x.identities[0]?.contacts).toMatchObject([
			{ label: "Desk", value: "04595257" },
			{ label: "統一編號", value: "04595257" },
		]);
		expect(x.otherText).toEqual([]);
	});
	it("files a detail under any printed tax label as the tax ID, on the role the reading chose", () => {
		const second = identity({
			department: { local: "南區", latin: "" },
			contacts: [
				contact("other", "０４５９-５２５７", { label: "統編：" }),
				contact("other", "04595253", { label: "vat no." }),
				contact("other", "GB123456789", { label: "VAT No." }),
				contact("phone", "04595257", { label: "統編" }),
			],
		});
		const x = read(["統編 04595257"], [identity(), second]);
		expect(x.identities[1]?.contacts).toMatchObject([
			{ kind: "other", label: "統一編號", value: "04595257" },
			{ kind: "other", label: "統一編號", value: "04595253" },
			{ kind: "other", label: "VAT No.", value: "GB123456789" },
			{ kind: "phone", label: "統編", value: "04595257" },
		]);
		// With two roles the printed line stays where it is; only the failed check is marked.
		expect(x.otherText).toEqual(["統編 04595257"]);
		expect(x.uncertain).toEqual([
			{ path: "identities[1].contacts[1].value", reason: "@invalid_tax_id" },
		]);
		// On a single role the same number printed again is not listed twice.
		const one = read(
			["Tax ID: 04595257"],
			[identity({ contacts: [contact("other", "04595257", { label: "Tax ID" })] })],
		);
		expect(one.identities[0]?.contacts).toMatchObject([{ label: "統一編號", value: "04595257" }]);
		expect(one.otherText).toEqual([]);
	});
	it("marks both conflicting values at their final paths", () => {
		const x = read(["統一編號 04595252", "服務", "統編10458575"]);
		expect(x.otherText).toEqual(["服務", "統編10458575"]);
		expect(x.uncertain).toEqual([
			{ path: "identities[0].contacts[0].value", reason: "@conflicting_tax_ids" },
			{ path: "otherText[1]", reason: "@conflicting_tax_ids" },
		]);
		expect(x.uncertain.map((m) => readFieldPath(x, m.path))).toEqual(["04595252", "統編10458575"]);
	});
	it.each(["04595253", "045"])("keeps and marks %s", (value) => {
		const x = read([`統編${value}`]);
		expect(x.uncertain).toEqual([
			{ path: "identities[0].contacts[0].value", reason: "@invalid_tax_id" },
		]);
		expect(x.identities[0]?.contacts[0]?.value).toBe(value);
	});
	it("applies the same rule to a QR vCard property and labelled note", () => {
		const qr = qrOf(
			"BEGIN:VCARD\nVERSION:3.0\nORG:Paper Kite\nX-TAX-ID:０４５９５２５７\nNOTE:統編 04595257\nEND:VCARD",
		);
		expect(draftFromQr(qr)).toMatchObject({
			identities: [{ contacts: [{ kind: "other", value: "04595257", label: "統一編號" }] }],
			otherText: [],
			uncertain: [],
		});
	});
	it("bounds QR tax properties and labelled note lines at the reading limit", () => {
		for (const prefix of ["X-TAX-ID:", "NOTE:統編"]) {
			for (const count of [30, 31]) {
				const rows = Array.from({ length: count }, (_, i) => `${prefix}${i}`);
				const qr = qrOf(["BEGIN:VCARD", "VERSION:3.0", ...rows, "END:VCARD"].join("\n"));
				expect(qr.taxLines).toHaveLength(count === 30 ? 30 : 0);
				expect(draftFromQr(qr).otherText).toHaveLength(count === 30 ? 30 : 0);
			}
		}
	});
	it("retains the print when a full role cannot take another detail", () => {
		for (const count of [49, 50]) {
			const x = read(
				["統編04595257"],
				[
					identity({
						contacts: Array.from({ length: count }, (_, i) => contact("other", `desk-${i}`)),
					}),
				],
			);
			expect(x.identities[0]?.contacts).toHaveLength(50);
			expect(x.otherText).toEqual(count === 50 ? ["統編04595257"] : []);
		}
	});
});
