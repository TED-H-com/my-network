import { DRAFT_LIMITS } from "../../shared/api.ts";
import { AppError } from "../../shared/errors.ts";
import type { ReadingLimit } from "../../shared/extraction.ts";

// String.length counts UTF-16 code units, just like the edit schemas.
export const LIMITS = {
	draftBytes: DRAFT_LIMITS.bytes,
	name: 500,
	organization: 500,
	department: 500,
	title: 500,
	reading: 200,
	label: 100,
	value: 2000,
	extension: 20,
	tag: 60,
	otherText: 1000,
	reason: 300,
	identities: 20,
	titles: 20,
	contacts: 50,
	otherTexts: 30,
	tags: 8,
	languages: 10,
	uncertain: 60,
} as const;

export class ReadingLimitError extends AppError {
	readonly violation: ReadingLimit;

	constructor(field: ReadingLimit["field"]) {
		const limit = LIMITS[field];
		super("upstream_failed", `Reading exceeds the limit for ${field} (${limit})`, {
			details: { reason: "too_long", field, limit },
		});
		this.violation = { field, limit };
	}
}

export function checkLimit(field: ReadingLimit["field"], length: number) {
	if (length > LIMITS[field]) throw new ReadingLimitError(field);
}
