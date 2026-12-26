const HEX: readonly string[] = Array.from({ length: 256 }, (_, i) =>
	i.toString(16).padStart(2, "0"),
);

let lastMs = 0;
let counter = 0;

/**
 * UUIDv7 (RFC 9562): a 48-bit Unix millisecond timestamp, a 12-bit counter, then random bits.
 *
 * Ids sort by creation time as plain text, so "newest first" lists use the primary key index on
 * both SQLite and Postgres. The counter keeps ids strictly increasing inside one process even
 * when several are created in the same millisecond.
 */
export function newId(nowMs: number = Date.now()): string {
	const bytes = new Uint8Array(16);
	crypto.getRandomValues(bytes);

	if (nowMs > lastMs) {
		lastMs = nowMs;
		// Start low so there is room to count up within the same millisecond.
		counter = ((bytes[6] ?? 0) << 3) & 0x7ff;
	} else {
		counter += 1;
		if (counter > 0xfff) {
			lastMs += 1;
			counter = 0;
		}
	}

	let ts = lastMs;
	for (let i = 5; i >= 0; i--) {
		bytes[i] = ts % 256;
		ts = Math.floor(ts / 256);
	}
	bytes[6] = 0x70 | (counter >> 8);
	bytes[7] = counter & 0xff;
	bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;

	let out = "";
	for (let i = 0; i < 16; i++) {
		if (i === 4 || i === 6 || i === 8 || i === 10) out += "-";
		out += HEX[bytes[i] ?? 0];
	}
	return out;
}

const ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export function isId(value: string): boolean {
	return ID_PATTERN.test(value);
}

/** Current instant as an ISO-8601 UTC string, the storage format for every timestamp column. */
export function nowIso(now: Date = new Date()): string {
	return now.toISOString();
}

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/** True for a real calendar date written as `YYYY-MM-DD`. */
export function isIsoDate(value: string): boolean {
	if (!DATE_PATTERN.test(value)) return false;
	const parsed = new Date(`${value}T00:00:00Z`);
	return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

/**
 * The calendar date `days` after (or, negative, before) a date written as `YYYY-MM-DD`. Dates are
 * counted in the calendar, not in hours, so a change of clocks never shifts the answer.
 */
export function addDays(date: string, days: number): string {
	const start = new Date(`${date}T00:00:00Z`);
	start.setUTCDate(start.getUTCDate() + days);
	return start.toISOString().slice(0, 10);
}

/** Calendar date in the given IANA time zone as `YYYY-MM-DD`. */
export function localDate(timeZone: string, now: Date = new Date()): string {
	const parts = new Intl.DateTimeFormat("en-CA", {
		timeZone,
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
	}).formatToParts(now);
	const pick = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
	return `${pick("year")}-${pick("month")}-${pick("day")}`;
}
