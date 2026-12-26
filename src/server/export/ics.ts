import { AppError } from "../../shared/errors.ts";
import { isIsoDate } from "../../shared/ids.ts";

import { escapeText, foldLine } from "./content-line.ts";
import { type ExportLanguage, exportLabels } from "./labels.ts";

export { escapeText as escapeIcsText, foldLine as foldIcsLine };

export interface FollowUp {
	personId: string;
	name: string;
	/** Calendar date in `YYYY-MM-DD` format. */
	date: string;
	note: string;
	url: string | null;
}

const ONE_DAY_MS = 86_400_000;

function formatUtcTimestamp(date: Date): string {
	if (Number.isNaN(date.getTime())) {
		throw new AppError("bad_request", "Invalid timestamp for DTSTAMP");
	}
	return date
		.toISOString()
		.replace(/\.\d{3}Z$/, "Z")
		.replace(/[-:]/g, "");
}

function compactDate(isoDate: string): string {
	return isoDate.replace(/-/g, "");
}

function nextCalendarDayCompact(isoDate: string): string {
	const start = new Date(`${isoDate}T00:00:00Z`);
	const next = new Date(start.getTime() + ONE_DAY_MS);
	return compactDate(next.toISOString().slice(0, 10));
}

export function toIcsCalendar(
	items: readonly FollowUp[],
	options: { calendarName: string; productId: string; now: Date; language?: ExportLanguage },
): string {
	const labels = exportLabels(options.language);
	const dtstamp = formatUtcTimestamp(options.now);
	const calName = escapeText(options.calendarName);
	const prodId = escapeText(options.productId.trim());
	if (prodId === "") {
		throw new AppError("bad_request", "Calendar productId must not be empty");
	}

	const lines: string[] = [
		"BEGIN:VCALENDAR",
		"VERSION:2.0",
		`PRODID:${prodId}`,
		"CALSCALE:GREGORIAN",
		`NAME:${calName}`,
		`X-WR-CALNAME:${calName}`,
	];

	const seenPersonCounts = new Map<string, number>();

	for (const item of items) {
		if (item.personId.trim() === "") {
			throw new AppError("bad_request", "Follow-up personId must not be empty");
		}
		if (!isIsoDate(item.date)) {
			throw new AppError("bad_request", `Invalid follow-up date: ${item.date}`);
		}

		const baseToken = escapeText(item.personId);
		const prevCount = seenPersonCounts.get(baseToken) ?? 0;
		seenPersonCounts.set(baseToken, prevCount + 1);
		// Stable per-person UID so rescheduling updates the existing calendar event in place.
		const uid =
			prevCount === 0
				? `followup-${baseToken}@my-network`
				: `followup-${baseToken}/${prevCount + 1}@my-network`;

		const dtStart = compactDate(item.date);
		const dtEnd = nextCalendarDayCompact(item.date);
		const summaryText =
			item.name.trim() !== "" ? `${labels.followUp}: ${item.name}` : labels.followUp;

		lines.push("BEGIN:VEVENT");
		lines.push(`UID:${uid}`);
		lines.push(`DTSTAMP:${dtstamp}`);
		lines.push(`DTSTART;VALUE=DATE:${dtStart}`);
		lines.push(`DTEND;VALUE=DATE:${dtEnd}`);
		lines.push(`SUMMARY:${escapeText(summaryText)}`);

		const cleanUrl = item.url !== null ? item.url.replace(/[\r\n]+/g, "").trim() : "";
		const descParts: string[] = [];
		if (item.note !== "") descParts.push(item.note);
		if (cleanUrl !== "") descParts.push(cleanUrl);
		if (descParts.length > 0) {
			lines.push(`DESCRIPTION:${escapeText(descParts.join("\n"))}`);
		}
		if (cleanUrl !== "") {
			lines.push(`URL:${cleanUrl}`);
		}

		lines.push("TRANSP:TRANSPARENT");

		// A relative alarm avoids assuming a time zone for the floating date.
		lines.push("BEGIN:VALARM");
		lines.push("ACTION:DISPLAY");
		lines.push(`DESCRIPTION:${escapeText(summaryText)}`);
		lines.push("TRIGGER:PT9H");
		lines.push("END:VALARM");

		lines.push("END:VEVENT");
	}

	lines.push("END:VCALENDAR");
	return `${lines.map(foldLine).join("\r\n")}\r\n`;
}
