import { z } from "zod";
import { bilingual, bilingualSchema } from "../../shared/bilingual.ts";
import { AppError } from "../../shared/errors.ts";
import { type PersonDetail, personDetailSchema } from "../../shared/model.ts";
import { usableNameParts } from "../../shared/name-parts.ts";

export const EXPORT_FORMAT = "my-network.export";
export const EXPORT_VERSION = 1;

const jsonExportEnvelopeSchema = z.strictObject({
	format: z.literal(EXPORT_FORMAT),
	version: z.literal(EXPORT_VERSION),
	exportedAt: z.string().refine((value) => value.trim() !== ""),
	appVersion: z.string().refine((value) => value.trim() !== ""),
	people: z.array(
		personDetailSchema.extend({
			familyName: bilingualSchema.optional(),
			givenName: bilingualSchema.optional(),
		}),
	),
});

export function toJsonExport(
	people: readonly PersonDetail[],
	meta: { exportedAt: string; appVersion: string },
): string {
	if (meta.exportedAt.trim() === "" || meta.appVersion.trim() === "") {
		throw new AppError("bad_request", "Export metadata requires exportedAt and appVersion");
	}
	const payload = {
		format: EXPORT_FORMAT,
		version: EXPORT_VERSION,
		exportedAt: meta.exportedAt,
		appVersion: meta.appVersion,
		people: people.map((person) => {
			const { familyName, givenName, ...legacy } = person;
			const usable = usableNameParts(person.name, familyName, givenName);
			if (!usable.local && !usable.latin) return legacy;
			return {
				...legacy,
				familyName: bilingual(usable.local?.family, usable.latin?.family),
				givenName: bilingual(usable.local?.given, usable.latin?.given),
			};
		}),
	};
	return `${JSON.stringify(payload, null, 2)}\n`;
}

export function parseJsonExport(text: string): {
	people: PersonDetail[];
	exportedAt: string;
	appVersion: string;
} {
	if (typeof text !== "string" || text.trim() === "") {
		throw new AppError("bad_request", "Invalid JSON export: empty input");
	}

	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch (error) {
		throw new AppError("bad_request", "Invalid JSON export: malformed JSON", {
			cause: error,
		});
	}

	const parsed = jsonExportEnvelopeSchema.safeParse(raw);
	if (!parsed.success) {
		throw new AppError("bad_request", "Invalid JSON export payload", {
			details: {
				issues: parsed.error.issues.map((issue) => ({
					path: issue.path.map(String).join("."),
					message: issue.message,
				})),
			},
		});
	}

	return {
		people: parsed.data.people,
		exportedAt: parsed.data.exportedAt,
		appVersion: parsed.data.appVersion,
	};
}
