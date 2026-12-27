import { z } from "zod";
import type { Bilingual } from "../../shared/bilingual.ts";
import { isIsoDate } from "../../shared/ids.ts";
import type { Identity, PersonDetail } from "../../shared/model.ts";
import { ORG_KINDS, TAG_CATEGORIES } from "../../shared/vocab.ts";

// Both writers separate current from former titles so other readers see the current
// ones first. Within each list the order is stable.
export function titleOrder(role: Identity) {
	return role.titles.map((title) => (title.isCurrent ? "C" : "P")).join("");
}

// Only the distinctions absent from standard vCard fields. The visible FN,
// ORG, TITLE, contact properties, CATEGORIES, NOTE and PHOTO supply the data.
// Text escapes collapse CRLF and CR to LF, so retain affected spellings only.
const original = z.string().optional();
const sides = z.object({ local: original, latin: original }).optional();
const date = z.string().refine(isIsoDate).nullable();
const point = z.object({
	value: original,
	valueLatin: original,
	extension: original,
	label: original,
	primary: z.boolean().optional(),
});
export const vCardMetadata = z.object({
	version: z.literal(1),
	categories: z.array(z.enum(TAG_CATEGORIES)),
	lastContactedDate: date,
	nextFollowupDate: date,
	nextFollowupNote: z.string(),
	roles: z.array(
		z.object({
			kind: z.enum(ORG_KINDS).optional(),
			primary: z.boolean(),
			startDate: date,
			endDate: date,
			note: z.string(),
			titleOrder: z.string(),
			organization: sides,
			department: sides,
			titles: z.record(z.string(), sides).optional(),
		}),
	),
	points: z.record(z.string(), point),
	name: sides,
	reading: original,
	nickname: original,
	note: original,
	tags: z.record(z.string(), original).optional(),
});
type Metadata = z.infer<typeof vCardMetadata>;

const withCR = (text: string) => (text.includes("\r") ? text : undefined);
function originalSides(value: Bilingual) {
	if (!withCR(value.local) && !withCR(value.latin)) return;
	return { local: withCR(value.local), latin: withCR(value.latin) };
}

export function transferMetadata(
	person: PersonDetail,
	roles: Identity[],
	points: Metadata["points"],
) {
	return {
		version: 1,
		categories: person.tags.map((t) => t.category),
		lastContactedDate: person.lastContactedDate,
		nextFollowupDate: person.nextFollowupDate,
		nextFollowupNote: person.nextFollowupNote,
		roles: roles.map((role) => ({
			kind: role.organization?.kind,
			primary: role.isPrimary,
			startDate: role.startDate,
			endDate: role.endDate,
			note: role.note,
			titleOrder: titleOrder(role),
			organization: role.organization ? originalSides(role.organization.name) : undefined,
			department: originalSides(role.department),
			titles: role.titles.some((t) => originalSides(t.title))
				? Object.fromEntries(role.titles.map((t, i) => [i, originalSides(t.title)]))
				: undefined,
		})),
		points,
		name: originalSides(person.name),
		reading: withCR(person.reading),
		nickname: withCR(person.nickname),
		note: withCR(person.note),
		tags: person.tags.some((t) => withCR(t.name))
			? Object.fromEntries(person.tags.map((t, i) => [i, withCR(t.name)]))
			: undefined,
	} satisfies Metadata;
}
export type PointCorrections = Metadata["points"];
