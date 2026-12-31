import { z } from "zod";
import { bilingual, bilingualSchema } from "./bilingual.ts";
import { boxSchema, pointSchema } from "./geometry.ts";
import {
	CONTACT_KINDS,
	ORG_KINDS,
	PERSON_STATUSES,
	REVIEW_KINDS,
	REVIEW_STATUSES,
	TAG_CATEGORIES,
} from "./vocab.ts";

/**
 * Read models: what the server returns for a person, an organisation, a tag and so on.
 *
 * `PersonDetail` is the one complete picture of a person. The detail screen, every export format,
 * the printable cards and the MCP tools all start from it, so they can never disagree about what
 * a person's identities, titles and contact details are.
 */

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

export const tagSchema = z.object({
	id: z.string(),
	name: z.string(),
	category: z.enum(TAG_CATEGORIES),
});
export type Tag = z.infer<typeof tagSchema>;

export const tagWithCountSchema = tagSchema.extend({ personCount: z.number().int() });
export type TagWithCount = z.infer<typeof tagWithCountSchema>;

const personTagSchema = tagSchema.extend({ source: z.enum(["user", "ai"]) });
export type PersonTag = z.infer<typeof personTagSchema>;

const contactSchema = z.object({
	id: z.string(),
	/** Null for personal details that belong to no single role. */
	identityId: z.string().nullable(),
	kind: z.enum(CONTACT_KINDS),
	label: z.string(),
	/** Verbatim. For an address this is the whole address as printed, in the local script. */
	value: z.string(),
	/** Latin-script form of an address, verbatim, when one exists. */
	valueLatin: z.string(),
	/** E.164 phone, lower-cased email or bare URL for matching and for `tel:` / `mailto:` links. */
	normalized: z.string(),
	extension: z.string(),
	isPrimary: z.boolean(),
	status: z.enum(["active", "retired"]),
	sourceCardId: z.string().nullable(),
});
export type Contact = z.infer<typeof contactSchema>;

const organizationRefSchema = z.object({
	id: z.string(),
	name: bilingualSchema,
	kind: z.enum(ORG_KINDS),
});

const titleSchema = z.object({
	id: z.string(),
	title: bilingualSchema,
	/** False for a title the person no longer holds. Past titles are kept as history. */
	isCurrent: z.boolean(),
	sourceCardId: z.string().nullable(),
});
export type Title = z.infer<typeof titleSchema>;

const identitySchema = z.object({
	id: z.string(),
	/** Absent on detail responses from older servers. */
	sortOrder: z.number().int().optional(),
	organization: organizationRefSchema.nullable(),
	department: bilingualSchema,
	isPrimary: z.boolean(),
	isCurrent: z.boolean(),
	startDate: isoDate.nullable(),
	endDate: isoDate.nullable(),
	note: z.string(),
	titles: z.array(titleSchema),
	contacts: z.array(contactSchema),
	/** Cards that show this identity, newest first. */
	cardIds: z.array(z.string()),
});
export type Identity = z.infer<typeof identitySchema>;

/** Only active details from the selected role belong on a public card. */
export function isActiveContact(contact: Contact): boolean {
	return contact.status !== "retired";
}

/** The public address-book card shows former titles only for an ended role with no current titles. */
export function heldRoleTitles(identity: Identity) {
	const held = identity.titles.filter((t) => t.isCurrent);
	return held.length || identity.isCurrent ? held : identity.titles;
}

export const faceSchema = z.object({
	id: z.string(),
	source: z.enum(["person_photo", "card_image"]),
	personPhotoId: z.string().nullable(),
	cardImageId: z.string().nullable(),
	box: boxSchema,
	landmarks: z.array(pointSchema),
	score: z.number(),
	/** Square crop of the face, for avatars and for the "is this the same person?" question. */
	cropSha: z.string().nullable(),
	personId: z.string().nullable(),
});
export type Face = z.infer<typeof faceSchema>;

export const personPhotoSchema = z.object({
	id: z.string(),
	personId: z.string().nullable(),
	cardId: z.string().nullable(),
	originalSha: z.string(),
	thumbSha: z.string(),
	width: z.number().int(),
	height: z.number().int(),
	createdAt: z.string(),
	faces: z.array(faceSchema),
});
export type PersonPhoto = z.infer<typeof personPhotoSchema>;

/** A person as shown in lists: enough to recognise them at a glance. */
export const personSummarySchema = z.object({
	id: z.string(),
	name: bilingualSchema,
	nickname: z.string(),
	isSelf: z.boolean(),
	status: z.enum(PERSON_STATUSES),
	/** Face crop used as the avatar, if the person has a confirmed face. */
	avatarSha: z.string().nullable(),
	/** The main current identity, for the one-line subtitle. */
	headline: z
		.object({
			organization: bilingualSchema,
			title: bilingualSchema,
		})
		.nullable(),
	identityCount: z.number().int(),
	cardCount: z.number().int(),
	tags: z.array(tagSchema),
	lastContactedDate: isoDate.nullable(),
	nextFollowupDate: isoDate.nullable(),
	updatedAt: z.string(),
});
export type PersonSummary = z.infer<typeof personSummarySchema>;

const personCardSchema = z.object({
	id: z.string(),
	receivedDate: isoDate.nullable(),
	occasion: z.string(),
	introducerText: z.string(),
	introducerPersonId: z.string().nullable(),
	note: z.string(),
	identityIds: z.array(z.string()),
	images: z.array(
		z.object({
			id: z.string(),
			side: z.enum(["front", "back"]),
			/** The flattened card if it was cropped, otherwise the photo as taken. */
			displaySha: z.string(),
			thumbSha: z.string().nullable(),
		}),
	),
	createdAt: z.string(),
});
export type PersonCard = z.infer<typeof personCardSchema>;

export const personDetailSchema = z.object({
	mergeId: z.string().optional(),
	googleStoppedResourceName: z.string().optional(),
	googleSyncCleared: z.boolean().optional(),
	/** Owner only. Number of cards per linked introducer, including archived cards. */
	introducerCounts: z.record(z.string(), z.number().int().positive()).optional(),
	id: z.string(),
	name: bilingualSchema,
	familyName: bilingualSchema.default(bilingual),
	givenName: bilingualSchema.default(bilingual),
	reading: z.string(),
	nickname: z.string(),
	isSelf: z.boolean(),
	status: z.enum(PERSON_STATUSES),
	note: z.string(),
	lastContactedDate: isoDate.nullable(),
	nextFollowupDate: isoDate.nullable(),
	nextFollowupNote: z.string(),
	avatarSha: z.string().nullable(),
	/** The face the owner picked as the avatar. Null: the best confirmed face is used. */
	avatarFaceId: z.string().nullable(),
	/** Primary identity first, then current ones, then past ones. */
	identities: z.array(identitySchema),
	/** Personal contact details that belong to no single identity. */
	contacts: z.array(contactSchema),
	tags: z.array(personTagSchema),
	cards: z.array(personCardSchema),
	photos: z.array(personPhotoSchema),
	/**
	 * Every face confirmed as this person, wherever it was found: in their photos, in a photo
	 * filed under someone else, or printed on a card. These are what new faces are compared with.
	 */
	faces: z.array(faceSchema),
	createdAt: z.string(),
	updatedAt: z.string(),
});
/** Older JSON records can omit name parts. Parsing always supplies both pairs. */
export type PersonDetail = z.input<typeof personDetailSchema>;

export const organizationSummarySchema = z.object({
	id: z.string(),
	name: bilingualSchema,
	kind: z.enum(ORG_KINDS),
	website: z.string(),
	note: z.string(),
	personCount: z.number().int(),
	updatedAt: z.string(),
});
export type OrganizationSummary = z.infer<typeof organizationSummarySchema>;

export const organizationDetailSchema = organizationSummarySchema.extend({
	mergeId: z.string().optional(),
	/** Everyone who has or had a role here, with that role's titles. */
	members: z.array(
		z.object({
			person: personSummarySchema,
			identityId: z.string(),
			department: bilingualSchema,
			titles: z.array(titleSchema),
			isCurrent: z.boolean(),
		}),
	),
});
export type OrganizationDetail = z.infer<typeof organizationDetailSchema>;

export const reviewItemSchema = z.object({
	mergeId: z.string().optional(),
	id: z.string(),
	/** Opaque version of the stored question, echoed by answers that use it. */
	revision: z.string().min(1),
	kind: z.enum(REVIEW_KINDS),
	status: z.enum(REVIEW_STATUSES),
	cardId: z.string().nullable(),
	personId: z.string().nullable(),
	/** Kind-specific question data; see `reviewPayloadSchemas` in `review.ts`. */
	payload: z.record(z.string(), z.unknown()),
	createdAt: z.string(),
	resolvedAt: z.string().nullable(),
});
export type ReviewItem = z.infer<typeof reviewItemSchema>;
