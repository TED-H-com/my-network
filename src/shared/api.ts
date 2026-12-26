import { z } from "zod";
import { bilingualSchema } from "./bilingual.ts";
import { quadSchema } from "./geometry.ts";
import { isIsoDate } from "./ids.ts";
import { organizationSummarySchema, personSummarySchema, tagWithCountSchema } from "./model.ts";
import {
	CARD_SIDES,
	CARD_STATUSES,
	EXTRACTION_STATUSES,
	ORG_KINDS,
	TAG_CATEGORIES,
} from "./vocab.ts";

/**
 * Wire shapes of the HTTP API. The server builds its responses with these schemas and the web
 * client parses with the same ones, so the two cannot drift apart silently.
 */

export const healthSchema = z.object({
	status: z.literal("ok"),
	version: z.string(),
	backend: z.enum(["local", "supabase"]),
});
export type Health = z.infer<typeof healthSchema>;

export const LOGIN_METHODS = ["passphrase", "supabase"] as const;
export const TOKEN_SCOPES = ["read", "write"] as const;

/** `GET /api/session`: what the client needs to decide between setup, sign-in and the app. */
export const sessionStateSchema = z.object({
	authenticated: z.boolean(),
	/** True until the owner has chosen a passphrase. The setup code is printed by the server. */
	setupRequired: z.boolean(),
	/** `supabase`: sign in with the email and password of the owner's Supabase account. */
	loginMethod: z.enum(LOGIN_METHODS),
	passphraseMinLength: z.number().int(),
	/** How this request was recognised. Null when it was not. */
	via: z.enum(["session", "token"]).nullable(),
	/** What the caller may do. A browser session may do everything (`write`). */
	scope: z.enum(TOKEN_SCOPES).nullable(),
});
export type SessionState = z.infer<typeof sessionStateSchema>;

const secretText = z.string().min(1).max(2000);

export const setupRequestSchema = z.object({
	code: z.string().trim().min(1).max(64),
	passphrase: secretText,
});
export type SetupRequest = z.infer<typeof setupRequestSchema>;

export const loginRequestSchema = z.object({
	/** The passphrase, or the Supabase account password when `loginMethod` is `supabase`. */
	passphrase: secretText,
	/** Needed only when `loginMethod` is `supabase`. */
	email: z.string().trim().max(320).optional(),
});
export type LoginRequest = z.infer<typeof loginRequestSchema>;

export const passphraseChangeSchema = z.object({ current: secretText, next: secretText });
export type PassphraseChange = z.infer<typeof passphraseChangeSchema>;

/** One signed-in browser. */
export const deviceSessionSchema = z.object({
	id: z.string(),
	createdAt: z.string(),
	lastSeenAt: z.string(),
	expiresAt: z.string(),
	userAgent: z.string(),
	/** The browser making this request. */
	current: z.boolean(),
});
export type DeviceSession = z.infer<typeof deviceSessionSchema>;
export const deviceSessionListSchema = z.object({ items: z.array(deviceSessionSchema) });
export type DeviceSessionList = z.infer<typeof deviceSessionListSchema>;

export const apiTokenSchema = z.object({
	id: z.string(),
	name: z.string(),
	/** Start of the token, to tell tokens apart. The token itself is shown once, when created. */
	prefix: z.string(),
	scope: z.enum(TOKEN_SCOPES),
	createdAt: z.string(),
	lastUsedAt: z.string().nullable(),
	revokedAt: z.string().nullable(),
});
export type ApiToken = z.infer<typeof apiTokenSchema>;
export const apiTokenListSchema = z.object({ items: z.array(apiTokenSchema) });
export type ApiTokenList = z.infer<typeof apiTokenListSchema>;

export const apiTokenCreateSchema = z.object({
	name: z.string().trim().min(1).max(80),
	scope: z.enum(TOKEN_SCOPES),
});
export type ApiTokenCreate = z.infer<typeof apiTokenCreateSchema>;

export const apiTokenCreatedSchema = apiTokenSchema.extend({ token: z.string() });
export type ApiTokenCreated = z.infer<typeof apiTokenCreatedSchema>;

/**
 * What the server tells open browser tabs over `GET /api/events` (server-sent events). An event
 * says what changed, never the data itself: the client refetches what it is showing.
 */
export const serverEventSchema = z.discriminatedUnion("type", [
	/** A card moved along the background pipeline, or its content changed. */
	z.object({ type: z.literal("card"), cardId: z.string() }),
	/** A person was created or changed. */
	z.object({ type: z.literal("person"), personId: z.string() }),
	/** Questions were added to or removed from the review list. */
	z.object({ type: z.literal("review") }),
	/** A background job is waiting. Used inside the server; clients may ignore it. */
	z.object({ type: z.literal("job") }),
]);
export type ServerEvent = z.infer<typeof serverEventSchema>;

export const cardImageSchema = z.object({
	id: z.string(),
	side: z.enum(CARD_SIDES),
	/** Blob keys. The client fetches bytes from `/api/blobs/<key>`. */
	originalSha: z.string(),
	croppedSha: z.string().nullable(),
	thumbSha: z.string().nullable(),
	width: z.number().int(),
	height: z.number().int(),
	quad: quadSchema.nullable(),
	cropMethod: z.string(),
	rotation: z.number().int(),
});
export type CardImage = z.infer<typeof cardImageSchema>;

export const cardSummarySchema = z.object({
	id: z.string(),
	status: z.enum(CARD_STATUSES),
	extractionStatus: z.enum(EXTRACTION_STATUSES),
	personId: z.string().nullable(),
	receivedDate: z.string().nullable(),
	createdAt: z.string(),
	images: z.array(cardImageSchema),
});
export type CardSummary = z.infer<typeof cardSummarySchema>;

export const cardListSchema = z.object({
	items: z.array(cardSummarySchema),
	/** Pass as `cursor` to get the next page. Null on the last page. */
	nextCursor: z.string().nullable(),
});
export type CardList = z.infer<typeof cardListSchema>;

export const pageQuerySchema = z.object({
	limit: z.coerce.number().int().min(1).max(200).default(50),
	cursor: z.string().min(1).optional(),
});
export type PageQuery = z.infer<typeof pageQuerySchema>;

export function blobUrl(sha256: string): string {
	return `/api/blobs/${sha256}`;
}

/** A list written in a query string as `a,b,c`. */
const csvList = z.preprocess(
	(value) =>
		typeof value === "string"
			? value
					.split(",")
					.map((part) => part.trim())
					.filter((part) => part !== "")
			: value,
	z.array(z.string()).max(50).default([]),
);
const dateParam = z.string().refine(isIsoDate, "must be a date written as YYYY-MM-DD").optional();

export const PEOPLE_SORTS = ["name", "recent", "last_contacted", "followup"] as const;

export const peopleQuerySchema = z.object({
	/** Keywords. Every word must appear somewhere in what is stored about the person. */
	q: z.string().trim().max(200).default(""),
	/** People who carry all of these tags. */
	tagIds: csvList,
	organizationId: z.string().min(1).optional(),
	status: z.enum(["active", "archived"]).default("active"),
	/** The owner's own profile is kept out of the contact list unless asked for. */
	self: z.enum(["exclude", "include", "only"]).default("exclude"),
	/** `due`: follow-up date today or earlier. `scheduled`: any follow-up date. */
	followup: z.enum(["any", "due", "scheduled"]).default("any"),
	face: z.enum(["any", "with", "without"]).default("any"),
	/** Received a card from them within these dates (inclusive). */
	receivedFrom: dateParam,
	receivedTo: dateParam,
	sort: z.enum(PEOPLE_SORTS).default("name"),
	limit: z.coerce.number().int().min(1).max(200).default(50),
	cursor: z
		.string()
		.regex(/^\d{1,9}$/)
		.optional(),
});
export type PeopleQuery = z.infer<typeof peopleQuerySchema>;

export const personListSchema = z.object({
	items: z.array(personSummarySchema),
	nextCursor: z.string().nullable(),
	/** How many people match in all, not only on this page. */
	total: z.number().int(),
});
export type PersonList = z.infer<typeof personListSchema>;

export const organizationsQuerySchema = z.object({
	q: z.string().trim().max(200).default(""),
	kind: z.enum(ORG_KINDS).optional(),
	sort: z.enum(["people", "name", "recent"]).default("people"),
	limit: z.coerce.number().int().min(1).max(200).default(50),
	cursor: z
		.string()
		.regex(/^\d{1,9}$/)
		.optional(),
});
export type OrganizationsQuery = z.infer<typeof organizationsQuerySchema>;

export const organizationListSchema = z.object({
	items: z.array(organizationSummarySchema),
	nextCursor: z.string().nullable(),
	total: z.number().int(),
});
export type OrganizationList = z.infer<typeof organizationListSchema>;

export const organizationSaveSchema = z.object({
	name: bilingualSchema.extend({ local: z.string().max(500), latin: z.string().max(500) }),
	kind: z.enum(ORG_KINDS),
	website: z.string().max(500),
	note: z.string().max(4000),
	/** `updatedAt` the form was loaded with; a stale value refuses the save. Null skips the check. */
	baseUpdatedAt: z.string().nullable(),
});
export type OrganizationSave = z.infer<typeof organizationSaveSchema>;

export const tagListSchema = z.object({ items: z.array(tagWithCountSchema) });
export type TagList = z.infer<typeof tagListSchema>;

export const tagSaveSchema = z.object({
	name: z.string().trim().min(1).max(60),
	category: z.enum(TAG_CATEGORIES),
});
export type TagSave = z.infer<typeof tagSaveSchema>;

/** Adds or removes one tag on many people at once (multi-select in the contact list). */
export const bulkTagSchema = z.object({
	personIds: z.array(z.string()).min(1).max(500),
	tag: tagSaveSchema,
	action: z.enum(["add", "remove"]),
});
export type BulkTag = z.infer<typeof bulkTagSchema>;
