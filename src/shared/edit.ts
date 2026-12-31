import { z } from "zod";
import { bilingual, bilingualSchema, hasMatchableText } from "./bilingual.ts";
import { entityId } from "./entity-id.ts";
import { isIsoDate } from "./ids.ts";
import type { PersonDetail } from "./model.ts";
import { CONTACT_KINDS, ORG_KINDS, TAG_CATEGORIES } from "./vocab.ts";

/**
 * The editable document of one person.
 *
 * Saving a person means sending the whole document; the server makes the stored state equal to
 * it in one transaction (rows with an `id` are updated, rows without are created, stored rows that
 * are absent are removed) and records the state before and after in the change log. Manual edits,
 * confirming a scanned card and restoring an earlier version all go through this one shape, so
 * there is a single place where a person's identities, titles and contact details are written.
 */

const text = (max: number) => z.string().max(max);
const bilingualText = bilingualSchema.extend({ local: text(500), latin: text(500) });
const dateOrNull = z.string().refine(isIsoDate, "must be a date written as YYYY-MM-DD").nullable();

export const contactEditSchema = z.object({
	id: z.string().nullable(),
	kind: z.enum(CONTACT_KINDS),
	label: text(100),
	value: text(2000),
	valueLatin: text(2000),
	extension: text(20),
	isPrimary: z.boolean(),
	status: z.enum(["active", "retired"]),
});
export type ContactEdit = z.infer<typeof contactEditSchema>;

const titleEditSchema = z.object({
	id: z.string().nullable(),
	title: bilingualText,
	isCurrent: z.boolean(),
});
export type TitleEdit = z.infer<typeof titleEditSchema>;

export const ROLE_LIMITS = { titles: 50, contacts: 100, cards: 500 } as const;
export const PERSON_LIMITS = { identities: 100, contacts: 100, tags: 200 } as const;

export const identityEditSchema = z.object({
	id: z.string().nullable(),
	/** Existing organisation to attach to. When null, `organization` is matched by name or created. */
	organizationId: z.string().nullable(),
	organization: bilingualText,
	organizationKind: z.enum(ORG_KINDS),
	department: bilingualText,
	isPrimary: z.boolean(),
	isCurrent: z.boolean(),
	startDate: dateOrNull,
	endDate: dateOrNull,
	note: text(4000),
	titles: z.array(titleEditSchema).max(ROLE_LIMITS.titles),
	contacts: z.array(contactEditSchema).max(ROLE_LIMITS.contacts),
	/** Cards of this person that show this role. A card may show several roles. */
	cardIds: z.array(z.string()).max(ROLE_LIMITS.cards),
});
export type IdentityEdit = z.infer<typeof identityEditSchema>;

export const tagEditSchema = z.object({
	/** Only for a vocabulary selection. Typed names keep name-based resolution. */
	selectedId: entityId.optional(),
	name: z.string().trim().min(1).max(60),
	category: z.enum(TAG_CATEGORIES),
	/** "ai" for a tag the AI suggested and the owner kept; "user" for one the owner chose. */
	source: z.enum(["user", "ai"]),
});
export const tagInputName = tagEditSchema.shape.name.refine(
	hasMatchableText,
	"A tag needs a searchable name",
);
export type TagEdit = z.infer<typeof tagEditSchema>;

export const personEditSchema = z.object({
	name: bilingualText,
	familyName: bilingualText.default(bilingual),
	givenName: bilingualText.default(bilingual),
	reading: text(200),
	nickname: text(200),
	note: text(20_000),
	isSelf: z.boolean(),
	lastContactedDate: dateOrNull,
	nextFollowupDate: dateOrNull,
	nextFollowupNote: text(2000),
	avatarFaceId: z.string().nullable(),
	identities: z.array(identityEditSchema).max(PERSON_LIMITS.identities),
	/** Personal contact details that belong to no single identity. */
	contacts: z.array(contactEditSchema).max(PERSON_LIMITS.contacts),
	// A restored contact can already exceed the limit. Saves check new links against stored IDs.
	tags: z.array(tagEditSchema),
});
export type PersonEdit = z.infer<typeof personEditSchema>;

/** Imports and person merges must fit the limits as a whole, including all tag links. */
export const importOrMergeEditSchema = personEditSchema.extend({
	tags: personEditSchema.shape.tags.max(PERSON_LIMITS.tags),
});

/** A follow-up can move to a new date without replacing its note. */
export const followupEditSchema = z.strictObject({
	date: personEditSchema.shape.nextFollowupDate,
	note: personEditSchema.shape.nextFollowupNote.optional(),
});

export function emptyPersonEdit(): PersonEdit {
	return {
		name: { local: "", latin: "" },
		familyName: bilingual(),
		givenName: bilingual(),
		reading: "",
		nickname: "",
		note: "",
		isSelf: false,
		lastContactedDate: null,
		nextFollowupDate: null,
		nextFollowupNote: "",
		avatarFaceId: null,
		identities: [],
		contacts: [],
		tags: [],
	};
}

const savedContact = contactEditSchema.extend({ id: entityId.nullable() });
const savedIdentity = identityEditSchema.extend({
	id: entityId.nullable(),
	contacts: z.array(savedContact).max(ROLE_LIMITS.contacts),
	titles: z.array(titleEditSchema.extend({ id: entityId.nullable() })).max(ROLE_LIMITS.titles),
});

/** A person create or update, with the version the document was edited from. */
export const personSaveSchema = z.object({
	edit: personEditSchema.extend({
		// Keep absence distinct from explicit blanks until the versioned edit has its base.
		familyName: bilingualText.optional(),
		givenName: bilingualText.optional(),
		tags: z.array(tagEditSchema.extend({ name: tagInputName })),
		contacts: z.array(savedContact).max(PERSON_LIMITS.contacts),
		identities: z.array(savedIdentity).max(PERSON_LIMITS.identities),
	}),
	/** Optional retry key for POST /api/people only. */
	clientKey: z.string().trim().min(8).max(100).optional(),
	/**
	 * `updatedAt` of the person when the form was loaded. The save is refused with `conflict` if
	 * the person has changed since, so a background job's additions are never silently undone.
	 */
	baseUpdatedAt: z.string().nullable(),
});
export type PersonSave = z.infer<typeof personSaveSchema>;

export function completeNameParts(edit: PersonSave["edit"]): PersonEdit {
	return {
		...edit,
		familyName: edit.familyName ?? bilingual(),
		givenName: edit.givenName ?? bilingual(),
	};
}

/**
 * The edit document for a person as the detail view shows them. It equals what the server's own
 * snapshot gives (tested against it), so an editor that starts from the detail and changes only
 * what the owner touched never drops ids, card links, title history or tag provenance.
 */
export function editFromDetail(person: PersonDetail): PersonEdit {
	return personEditSchema.parse({
		...person,
		identities: person.identities.map((role) => ({
			...role,
			organizationId: role.organization?.id ?? null,
			organization: role.organization?.name ?? bilingual(),
			organizationKind: role.organization?.kind ?? "other",
		})),
	});
}
