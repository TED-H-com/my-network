import { expect, it } from "vitest";
import { bilingual } from "../../shared/bilingual.ts";
import { CSV_HEADERS } from "../export/csv.ts";
import { readCsv } from "./csv.ts";
import { parseImportFile } from "./index.ts";

function native(cells: Record<string, string>) {
	const row = CSV_HEADERS.map((key) => `"${(cells[key] ?? "").replaceAll('"', '""')}"`);
	return parseImportFile(Buffer.from(`${CSV_HEADERS.join(",")}\r\n${row.join(",")}\r\n`))
		.contacts[0];
}

it("reports only the first five completed headings when the header quote never closes", () => {
	expect(() => parseImportFile(Buffer.from('姓名,公司,電話,部門,備註,私人,"未完'))).toThrow(
		expect.objectContaining({
			code: "unsupported_media",
			message:
				"Expected a vCard or a valid CSV. Missing closing quote. Columns found 姓名, 公司, 電話, 部門, 備註",
		}),
	);
});

it("rejects a CSV without a header before delivering any rows", () => {
	expect(() =>
		readCsv("\r\n", () => {
			throw new Error("Unexpected contact");
		}),
	).toThrow(
		expect.objectContaining({
			code: "unsupported_media",
			message: "Expected a vCard or contact CSV with a name or company column. Found ",
		}),
	);
});

it("uses Google File As for an unnamed contact and skips empty custom field values", () => {
	const file = parseImportFile(
		Buffer.from(
			"File As,Custom Field 1 - Label,Custom Field 1 - Value,Phone 1 - Value\r\n" +
				"王大明 David Wang,專長,設計 :::  ::: 研發,tel:%2B886212345678;ext=%30%37",
		),
	);
	expect(file.format).toBe("google-csv");
	const entry = file.contacts[0];
	expect(entry?.draft.person.name).toEqual(bilingual("王大明", "David Wang"));
	expect(entry?.extras).toEqual([
		{ label: "專長", value: "設計" },
		{ label: "專長", value: "研發" },
	]);
	expect(entry?.draft.sharedContacts).toEqual([
		{ kind: "phone", label: "", value: "+886212345678", extension: "07", valueLatin: "" },
	]);
});

it("keeps visible contacts and literal bracketed tags when native metadata is malformed", () => {
	const entry = native({
		name_local: "王大明",
		emails: "ming@example.test",
		contact_metadata: "[",
		tags: "[北區]; 研發",
		tag_categories: "region; unknown",
	});
	expect(entry?.draft.sharedContacts).toEqual([
		{ kind: "email", value: "ming@example.test", valueLatin: "", label: "", extension: "" },
	]);
	expect(entry?.tags).toEqual(["[北區]", "研發"]);
	expect(entry?.draft.tags).toEqual([]);
});

it("skips metadata without a value or matching contact and preserves the remaining address", () => {
	const entry = native({
		name_local: "王大明",
		address_local: "臺北市範例路一段",
		contact_metadata: JSON.stringify([
			{ kind: "phone", primary: true },
			{ kind: "address", label: "住家" },
		]),
	});
	expect(entry?.draft.sharedContacts).toEqual([
		{ kind: "address", value: "臺北市範例路一段", label: "住家", valueLatin: "", extension: "" },
	]);
	expect(entry?.native?.size).toBe(1);
});

it("leaves tags uncategorized when a valid category list is too short", () => {
	const entry = native({ name_local: "王大明", tags: "北區; 研發", tag_categories: "region" });
	expect(entry?.tags).toEqual(["北區", "研發"]);
	expect(entry?.draft.tags).toEqual([]);
});

it.each(["PCP", "XC", "PP", "CC"])(
	"preserves current and past columns despite inconsistent title order %s",
	(order) => {
		const entry = native({
			name_local: "王大明",
			titles_local: "經理",
			past_titles_local: "助理",
			title_order: order,
		});
		expect(entry?.draft.identities[0]?.titles).toEqual([bilingual("經理"), bilingual("助理")]);
		expect(entry?.roles[0]?.pastTitles).toEqual([1]);
	},
);

it("rejects a rolled-over leap day and an invalid month without losing a valid date", () => {
	const entry = native({
		name_local: "王大明",
		organization_local: "範例科技",
		start_date: "2024-02-29",
		last_contacted: "2025-02-29",
		next_followup: "2025-13-01",
	});
	expect(entry?.roles[0]?.startDate).toBe("2024-02-29");
	expect(entry?.lastContactedDate).toBeNull();
	expect(entry?.nextFollowupDate).toBeNull();
});
