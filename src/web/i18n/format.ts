import { badRequest } from "../../shared/errors.ts";
import { localDate } from "../../shared/ids.ts";
import type { UiLanguage } from "../../shared/vocab.ts";

const ISO_CALENDAR_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MS_PER_DAY = 86_400_000;

function intlLocaleFor(language: UiLanguage): string {
	return language === "zh-TW" ? "zh-Hant-TW" : "en-US";
}

interface UtcCalendarDate {
	readonly date: Date;
	readonly epochDay: number;
}

/**
 * Parses either a `YYYY-MM-DD` calendar date or an ISO-8601 timestamp into a UTC calendar date
 * so formatting never shifts by a day across local time zones.
 */
function parseUtcDate(input: string): UtcCalendarDate {
	const trimmed = input.trim();
	const calendarMatch = ISO_CALENDAR_DATE.exec(trimmed);
	if (calendarMatch !== null) {
		const year = Number(calendarMatch[1]);
		const month = Number(calendarMatch[2]);
		const day = Number(calendarMatch[3]);
		const utcMs = Date.UTC(year, month - 1, day);
		const check = new Date(utcMs);
		if (
			check.getUTCFullYear() !== year ||
			check.getUTCMonth() !== month - 1 ||
			check.getUTCDate() !== day
		) {
			throw badRequest(`Invalid calendar date: ${input}`);
		}
		return { date: check, epochDay: Math.floor(utcMs / MS_PER_DAY) };
	}

	const parsed = new Date(trimmed);
	if (Number.isNaN(parsed.getTime())) {
		throw badRequest(`Invalid ISO date: ${input}`);
	}
	const dayMs = Date.UTC(parsed.getUTCFullYear(), parsed.getUTCMonth(), parsed.getUTCDate());
	return { date: new Date(dayMs), epochDay: Math.floor(dayMs / MS_PER_DAY) };
}

export function formatMonth(period: string, language: UiLanguage): string {
	const date = new Date(`${period}-01T00:00:00Z`);
	if (language === "zh-TW") return `${date.getUTCFullYear()} 年 ${date.getUTCMonth() + 1} 月`;
	return new Intl.DateTimeFormat(intlLocaleFor(language), {
		month: "long",
		year: "numeric",
		timeZone: "UTC",
	}).format(date);
}

export function formatDate(isoDate: string, language: UiLanguage): string {
	const { date } = parseUtcDate(isoDate);
	return new Intl.DateTimeFormat(intlLocaleFor(language), {
		year: "numeric",
		month: "short",
		day: "numeric",
		timeZone: "UTC",
	}).format(date);
}

export function timestamp(
	iso: string,
	language: UiLanguage,
	timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone,
) {
	const instant = new Date(iso);
	const time = new Intl.DateTimeFormat("en-GB", {
		timeZone,
		hour: "2-digit",
		minute: "2-digit",
		hourCycle: "h23",
	}).format(instant);
	return `${formatDate(localDate(timeZone, instant), language)} ${time} ${timeZone}`;
}

export function formatRelativeDay(isoDate: string, today: string, language: UiLanguage): string {
	const target = parseUtcDate(isoDate);
	const reference = parseUtcDate(today);
	const diffDays = target.epochDay - reference.epochDay;
	return new Intl.RelativeTimeFormat(intlLocaleFor(language), {
		numeric: "auto",
	}).format(diffDays, "day");
}

// Full-width punctuation carries its own space. Chinese text adds no other
// space after a closing mark or before an opening one.
const FULL_WIDTH_END = /[。，、；：？！」』）】〕》〉]$/u;
const FULL_WIDTH_START = /^[（「『【〔《〈]/u;

/** The space between a sentence or label and what follows it: none after full-width punctuation. */
export function gapAfter(text: string): "" | " " {
	return FULL_WIDTH_END.test(text) ? "" : " ";
}

/** The space between two pieces of text: none next to full-width punctuation. */
export function gapBetween(before: string, after: string): "" | " " {
	return FULL_WIDTH_START.test(after) ? "" : gapAfter(before);
}

/**
 * Join the pieces of text that are present, with a space only where neither side carries one.
 * Spaces at the edges of a piece are dropped, so a blank piece adds nothing.
 */
export function joinSentences(...parts: readonly (string | false | null | undefined)[]): string {
	let text = "";
	for (const part of parts) {
		const piece = part ? part.trim() : "";
		if (!piece) continue;
		text = text ? `${text}${gapBetween(text, piece)}${piece}` : piece;
	}
	return text;
}

export function bytes(value: number | null) {
	if (value === null) return "—";
	const unit = value < 1024 ? 0 : Math.min(4, Math.floor(Math.log2(value) / 10));
	return `${Number((value / 1024 ** unit).toFixed(2))} ${["B", "KiB", "MiB", "GiB", "TiB"][unit]}`;
}
