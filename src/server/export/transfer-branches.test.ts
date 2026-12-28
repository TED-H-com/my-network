import { expect, it } from "vitest";
import { contact, person } from "../../../test/helpers/person-detail.ts";
import { parseImportFile } from "../import/index.ts";
import { toGoogleCsv } from "./csv.ts";
import { toIcsCalendar } from "./ics.ts";
import { toVCards } from "./vcard.ts";

it("restores carriage returns at the original tag indices after vCard newline folding", () => {
	const tags = [
		{ id: "one", name: "研發", source: "user", category: "custom" },
		{ id: "two", name: "北區\r\n聯絡", source: "user", category: "region" },
		{ id: "three", name: "設計\r交流", source: "user", category: "custom" },
	] as const;
	const text = toVCards([person({ tags: [...tags] })], {
		version: "4.0",
		layout: "person",
		prefer: "local",
		productId: "-//My Network//0.1.0//EN",
	});
	expect(text.split("\r\n")).toContain("CATEGORIES:研發,北區\\n聯絡,設計\\n交流");
	const entry = parseImportFile(Buffer.from(text)).contacts[0];
	expect(entry?.tags).toEqual(tags.map((t) => t.name));
	expect(entry?.draft.tags).toEqual(tags.map(({ name, category }) => ({ name, category })));
});

it("quotes Chinese account labels and handles verbatim in Google Notes", () => {
	const record = person({
		contacts: [contact("line", "大明", { identityId: null, label: '北區,"業務"' })],
	});
	const csv = toGoogleCsv([record], { prefer: "local" });
	expect(csv).toContain(',"line (北區,""業務""): 大明",');
	expect(parseImportFile(Buffer.from(csv)).contacts[0]?.note).toBe('line (北區,"業務"): 大明');
});

it("numbers repeated follow-up UIDs independently per person and retains Chinese summaries", () => {
	const first = { personId: "a", name: "王大明", date: "2026-01-02", note: "確認地址", url: null };
	const calendar = toIcsCalendar(
		[
			first,
			{ ...first, personId: "b", name: "林小明" },
			{ ...first, date: "2026-02-03" },
			{ ...first, date: "2026-03-04" },
		],
		{ productId: "-//My Network//EN", calendarName: "聯絡", now: new Date("2026-01-01T00:00:00Z") },
	);
	expect(calendar.split("\r\n").filter((line) => /^(UID|SUMMARY):/.test(line))).toEqual([
		"UID:followup-a@my-network",
		"SUMMARY:聯絡: 王大明",
		"UID:followup-b@my-network",
		"SUMMARY:聯絡: 林小明",
		"UID:followup-a/2@my-network",
		"SUMMARY:聯絡: 王大明",
		"UID:followup-a/3@my-network",
		"SUMMARY:聯絡: 王大明",
	]);
});
