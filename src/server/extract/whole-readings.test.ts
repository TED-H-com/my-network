import { expect, it } from "vitest";
import { cardContact, draftIdentity } from "../../../test/helpers/drafts.ts";
import { importDraftSchema } from "../../shared/api.ts";
import { bilingual } from "../../shared/bilingual.ts";
import {
	type CardExtraction,
	cardExtractionSchema,
	draftFromExtraction,
	emptyExtraction,
	type ReadingLimit,
} from "../../shared/extraction.ts";
import { parseQrPayload } from "../qr/payload.ts";
import { emptyQrFacts } from "./qr.ts";
import { draftFromQr } from "./read.ts";
import { finishExtraction } from "./validate.ts";

it("refuses the whole answer before splitting 𠮷 or cutting other text", () => {
	const raw = emptyExtraction();
	raw.person.name.local = `${"林".repeat(499)}𠮷`;
	raw.otherText = ["乙".repeat(1001)];
	try {
		const x = finishExtraction(raw);
		throw new Error(
			`accepted name=${x.person.name.local.length}, last unit=${x.person.name.local.charCodeAt(499).toString(16)}, line=${x.otherText[0]?.length}, doubts=${x.uncertain.length}`,
		);
	} catch (error) {
		expect(error).toMatchObject({
			code: "upstream_failed",
			details: { reason: "too_long", field: "name", limit: 500 },
		});
	}
});

it("omits the 2001-unit QR website whole", () => {
	const qr = emptyQrFacts();
	qr.links.push({ url: "https://example.org/".padEnd(2001, "a"), kind: "website", handle: "" });
	const draft = draftFromQr(qr);
	expect(draft.sharedContacts.map((c) => c.value.length)).toEqual([]);
});

function repeated<T>(count: number, item: (i: number) => T) {
	return Array.from({ length: count }, (_, i) => item(i));
}

function doubts(count: number) {
	const raw = emptyExtraction();
	raw.sharedContacts = repeated(31, (i) => cardContact("other", `Desk ${i}`, { label: "Room" }));
	raw.uncertain = repeated(count, (i) => ({
		path: `sharedContacts[${Math.floor(i / 2)}].${i % 2 === 0 ? "label" : "value"}`,
		reason: `Ink ${i}`,
	}));
	return raw;
}

const boundaries: [ReadingLimit["field"], number, (n: number) => Partial<CardExtraction>][] = [
	["name", 500, (n) => ({ person: { name: bilingual(`${"林".repeat(n - 2)}𠮷`), reading: "" } })],
	["organization", 500, (n) => ({ identities: [draftIdentity({ latin: "O".repeat(n) }, [])] })],
	[
		"department",
		500,
		(n) => ({ identities: [draftIdentity({}, [], { department: bilingual("部".repeat(n)) })] }),
	],
	["title", 500, (n) => ({ identities: [draftIdentity({}, [{ local: "長".repeat(n) }])] })],
	["reading", 200, (n) => ({ person: { name: bilingual("林"), reading: "り".repeat(n) } })],
	[
		"label",
		100,
		(n) => ({ sharedContacts: [cardContact("other", "Desk", { label: "L".repeat(n) })] }),
	],
	["value", 2000, (n) => ({ sharedContacts: [cardContact("other", "V".repeat(n))] })],
	[
		"value",
		2000,
		(n) => ({ sharedContacts: [cardContact("address", "臺", { valueLatin: "V".repeat(n) })] }),
	],
	[
		"extension",
		20,
		(n) => ({
			sharedContacts: [cardContact("phone", "+1 202 555 0112", { extension: "1".repeat(n) })],
		}),
	],
	["otherText", 1000, (n) => ({ otherText: ["乙".repeat(n)] })],
	[
		"reason",
		300,
		(n) => ({
			person: { name: bilingual("林"), reading: "" },
			uncertain: [{ path: "person.name.local", reason: "疑".repeat(n) }],
		}),
	],
	[
		"identities",
		20,
		(n) => ({ identities: repeated(n, (i) => draftIdentity({ latin: `Org ${i}` }, [])) }),
	],
	[
		"titles",
		20,
		(n) => ({
			identities: [
				draftIdentity(
					{},
					repeated(n, (i) => ({ latin: `Title ${i}` })),
				),
			],
		}),
	],
	[
		"contacts",
		50,
		(n) => ({
			identities: [
				draftIdentity({}, [], { contacts: repeated(n, (i) => cardContact("other", `Desk ${i}`)) }),
			],
		}),
	],
	[
		"contacts",
		50,
		(n) => ({ sharedContacts: repeated(n, (i) => cardContact("other", `Desk ${i}`)) }),
	],
	["otherTexts", 30, (n) => ({ otherText: repeated(n, (i) => `Line ${i}`) })],
	["languages", 10, (n) => ({ languages: repeated(n, (i) => `en-${100 + i}`) })],
	["uncertain", 60, doubts],
];
it.each(boundaries)(
	"keeps %s through %i and refuses the entire next answer (%#)",
	(field, limit, make) => {
		const input = (n: number) =>
			cardExtractionSchema.parse({ ...emptyExtraction(), otherText: ["Also printed"], ...make(n) });
		const exact = input(limit);
		const result = finishExtraction(exact);
		expect(result).toEqual(exact);
		expect(importDraftSchema.parse(draftFromExtraction(result))).toEqual(
			draftFromExtraction(result),
		);
		expect(() => finishExtraction(input(limit + 1))).toThrow(
			expect.objectContaining({
				code: "upstream_failed",
				details: { reason: "too_long", field, limit },
			}),
		);
	},
);

it("counts after whitespace and side cleanup and keeps only eight valid tag suggestions", () => {
	const raw = emptyExtraction();
	raw.person.name.latin = `  ${"林".repeat(498)}\n𠮷  `;
	raw.suggestedTags = [
		{ category: "industry", name: "A".repeat(61) },
		{ category: "industry", name: "---" },
		...repeated(9, (i) => ({ category: "industry" as const, name: String(i).repeat(60) })),
	];
	const result = finishExtraction(raw);
	expect(result.person.name).toEqual(bilingual(`${"林".repeat(498)}𠮷`));
	expect(result.suggestedTags).toEqual(
		repeated(8, (i) => ({ category: "industry", name: String(i).repeat(60) })),
	);
});

it("checks joined titles, generated doubts and the final QR conflict without losing a mark", () => {
	const raw = emptyExtraction();
	raw.identities = [
		draftIdentity(
			{ latin: "Studio" },
			repeated(20, (i) => ({ latin: `Role ${i}` })),
		),
		draftIdentity({ latin: "Studio" }, [{ latin: "Writer" }]),
	];
	expect(() => finishExtraction(raw)).toThrow(/titles/);
	const full = doubts(60);
	full.sharedContacts.push(cardContact("email", "invalid"));
	expect(() => finishExtraction(full)).toThrow(/uncertain/);
	const code = {
		...parseQrPayload("MECARD:N:Different;EMAIL:omitted@example.org;;"),
		codeId: "conflict",
	};
	const print = doubts(60);
	print.person.name.latin = "Example";
	const result = finishExtraction(print, { codes: [code] });
	expect(result).toEqual({
		...print,
		omittedQrCodes: [
			{ codeId: "conflict", reason: "field_too_long", field: "uncertain", limit: 60 },
		],
	});
	print.uncertain.pop();
	const fits = finishExtraction(print, { codes: [code] });
	expect(fits.uncertain).toHaveLength(60);
	expect(fits.sharedContacts.at(-1)?.value).toBe("omitted@example.org");
});

const qrFields: [ReadingLimit["field"], number, (n: number) => string][] = [
	["name", 500, (n) => `FN:${"林".repeat(n)}`],
	["reading", 200, (n) => `X-PHONETIC-FIRST-NAME:${"り".repeat(n)}`],
	["organization", 500, (n) => `ORG:${"甲".repeat(n)}`],
	["department", 500, (n) => `ORG:Example;${"乙".repeat(n)}`],
	["title", 500, (n) => `TITLE:${"長".repeat(n)}`],
	["value", 2000, (n) => `TEL:${"1".repeat(n)}`],
	["extension", 20, (n) => `TEL:tel:+12025550112;ext=${"1".repeat(n)}`],
	["value", 2000, (n) => `EMAIL:${"a".repeat(n - 12)}@example.org`],
	["value", 2000, (n) => `ADR:;;${"街".repeat(n)};;;;`],
	["value", 2000, (n) => `URL:${"https://example.org/".padEnd(n, "a")}`],
	["contacts", 50, (n) => repeated(n, (i) => `EMAIL:desk${i}@example.org`).join("\n")],
	["identities", 20, (n) => repeated(n, (i) => `ORG:Studio ${i}`).join("\n")],
	["titles", 20, (n) => repeated(n, (i) => `TITLE:Role ${i}`).join("\n")],
	["otherTexts", 30, (n) => repeated(n, (i) => `X-TAX-ID:${i}`).join("\n")],
	["otherText", 1000, (n) => `NOTE:統編${"1".repeat(n - 2)}`],
];
it.each(qrFields)(
	"uses the whole QR code through %s %i and none over (%#)",
	(field, limit, make) => {
		const code = (n: number) => ({
			...parseQrPayload(`BEGIN:VCARD\nVERSION:3.0\n${make(n)}\nEND:VCARD`),
			codeId: "check",
		});
		const exact = finishExtraction(emptyExtraction(), { codes: [code(limit)] });
		expect(exact.omittedQrCodes).toBeUndefined();
		expect(exact).not.toEqual(emptyExtraction());
		const model = emptyExtraction();
		model.otherText = ["Printed"];
		const good = { ...parseQrPayload("mailto:kept@example.org"), codeId: "good" };
		const result = finishExtraction(model, { codes: [code(limit + 1), good] });
		expect(result).toEqual({
			...model,
			sharedContacts: [cardContact("email", "kept@example.org", { label: "QR" })],
			omittedQrCodes: [{ codeId: "check", reason: "field_too_long", field, limit }],
		});
	},
);

it("rolls back a whole code that would overflow a full printed list, including its name", () => {
	const raw = emptyExtraction();
	raw.sharedContacts = repeated(50, (i) => cardContact("other", `Desk ${i}`));
	const codes = [
		{ ...parseQrPayload("MECARD:N:Omitted;EMAIL:extra@example.org;;"), codeId: "extra" },
		{ ...parseQrPayload("MECARD:N:Kept;;"), codeId: "safe" },
	];
	expect(finishExtraction(raw, { codes })).toEqual({
		...raw,
		person: { name: bilingual("", "Kept"), reading: "" },
		omittedQrCodes: [{ codeId: "extra", reason: "field_too_long", field: "contacts", limit: 50 }],
	});
});

it("refuses a draft one UTF-8 byte beyond the save limit even when each address fits", () => {
	const raw = emptyExtraction();
	const limit = 4 * 1024 ** 2;
	raw.identities = repeated(20, (i) =>
		draftIdentity({ latin: `Studio ${i}` }, [], {
			contacts: repeated(50, (j) =>
				cardContact("address", "街".repeat(600), { valueLatin: String(j).padEnd(1700, "A") }),
			),
		}),
	);
	let remaining = limit - Buffer.byteLength(JSON.stringify(draftFromExtraction(raw)));
	for (const role of raw.identities) {
		for (const point of role.contacts) {
			const count = Math.min(remaining, 3000);
			point.value += "街".repeat(Math.floor(count / 3));
			point.valueLatin += "A".repeat(count % 3);
			remaining -= count;
		}
	}
	const draft = draftFromExtraction(finishExtraction(raw));
	expect(Buffer.byteLength(JSON.stringify(draft))).toBe(limit);
	expect(importDraftSchema.safeParse(draft).success).toBe(true);
	raw.person.reading = "X";
	expect(() => finishExtraction(raw)).toThrow(/draftBytes/);
});

it("checks the input count even if several doubts point to the same value", () => {
	const raw = doubts(60);
	raw.uncertain.push({ path: "sharedContacts[0].label", reason: "One more" });
	expect(() => finishExtraction(raw)).toThrow(/uncertain/);
});
