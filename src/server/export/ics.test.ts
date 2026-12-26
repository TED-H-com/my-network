import { expect, it } from "vitest";
import { escapeIcsText, type FollowUp, foldIcsLine, toIcsCalendar } from "./ics.ts";

const options = {
	calendarName: "人脈, Calendar",
	productId: "-//Example//EN",
	now: new Date("2026-01-01T02:03:04.555+08:00"),
};
const item: FollowUp = {
	personId: "person-a",
	name: "王大明",
	date: "2024-02-29",
	note: "a\\b,c;d\r\nnext",
	url: "https://example.test/a",
};
it("writes a floating all-day event with a UTC stamp, exclusive end and relative display alarm", () => {
	const text = toIcsCalendar([item], options);
	expect(text.split("\r\n")).toEqual([
		"BEGIN:VCALENDAR",
		"VERSION:2.0",
		"PRODID:-//Example//EN",
		"CALSCALE:GREGORIAN",
		"NAME:人脈\\, Calendar",
		"X-WR-CALNAME:人脈\\, Calendar",
		"BEGIN:VEVENT",
		"UID:followup-person-a@my-network",
		"DTSTAMP:20251231T180304Z",
		"DTSTART;VALUE=DATE:20240229",
		"DTEND;VALUE=DATE:20240301",
		"SUMMARY:聯絡: 王大明",
		"DESCRIPTION:a\\\\b\\,c\\;d\\nnext\\nhttps://example.test/a",
		"URL:https://example.test/a",
		"TRANSP:TRANSPARENT",
		"BEGIN:VALARM",
		"ACTION:DISPLAY",
		"DESCRIPTION:聯絡: 王大明",
		"TRIGGER:PT9H",
		"END:VALARM",
		"END:VEVENT",
		"END:VCALENDAR",
		"",
	]);
});
it("keeps stable, distinct UIDs on reschedule and handles empty calendars", () => {
	const next = { ...item, date: "2026-12-31", note: "", url: null };
	const text = toIcsCalendar([next, { ...next, personId: "person a" }], options);
	expect(text.match(/^UID:.+$/gm)).toEqual([
		"UID:followup-person-a@my-network",
		"UID:followup-person a@my-network",
	]);
	expect(text).toContain("DTEND;VALUE=DATE:20270101");
	expect(text).not.toContain("URL:");
	expect(toIcsCalendar([], options)).not.toContain("VEVENT");
});
it("folds long CJK descriptions losslessly and escapes delimiters and line breaks", () => {
	const note = "漢字👋".repeat(80);
	const text = toIcsCalendar([{ ...item, note, url: null }], options);
	for (const line of text.split("\r\n")) {
		expect(Buffer.byteLength(line)).toBeLessThanOrEqual(75);
		expect(Buffer.from(line).toString()).toBe(line);
	}
	expect(text.replaceAll("\r\n ", "")).toContain(`DESCRIPTION:${note}\r\n`);
	expect(foldIcsLine(`${"漢".repeat(25)}😀`)).toBe(`${"漢".repeat(25)}\r\n 😀`);
	expect(escapeIcsText("a,b;c\\d\ne")).toBe("a\\,b\\;c\\\\d\\ne");
});
it("reports invalid dates, IDs, stamps and product IDs as bad requests", () => {
	const error = expect.objectContaining({ name: "AppError", code: "bad_request" });
	for (const change of [{ date: "2025-02-29" }, { date: "20240101" }, { personId: " " }])
		expect(() => toIcsCalendar([{ ...item, ...change }], options)).toThrowError(error);
	for (const change of [{ now: new Date(NaN) }, { productId: " " }])
		expect(() => toIcsCalendar([item], { ...options, ...change })).toThrowError(error);
});

it("labels the reminder in the chosen language and never translates the name", () => {
	const text = toIcsCalendar([item, { ...item, personId: "b", name: " " }], {
		...options,
		language: "en",
	});
	expect(text).toContain("SUMMARY:Follow up: 王大明\r\n");
	expect(text).toContain("SUMMARY:Follow up\r\n");
});
