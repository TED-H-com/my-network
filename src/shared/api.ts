import { isSupportedCountry } from "libphonenumber-js/min";
import { z } from "zod";
import { bilingualSchema } from "./bilingual.ts";
import { cardBaseSchema, relationshipSchema } from "./confirm.ts";
import {
	contactEditSchema,
	PERSON_LIMITS,
	personEditSchema,
	ROLE_LIMITS,
	tagEditSchema,
} from "./edit.ts";
import { entityId, lookupId } from "./entity-id.ts";
import { ERROR_CODES } from "./errors.ts";
import {
	cardDraftSchema,
	extractedTagSchema,
	omittedQrCodesSchema,
	readingLimitSchema,
	storedExtractionSchema,
} from "./extraction.ts";
import { quadSchema } from "./geometry.ts";
import { isIsoDate } from "./ids.ts";
import { lineViewSchema } from "./line.ts";
import {
	faceSchema,
	organizationSummarySchema,
	personDetailSchema,
	personPhotoSchema,
	personSummarySchema,
	tagSchema,
	tagWithCountSchema,
} from "./model.ts";
import { personCandidateSchema } from "./review.ts";
import { parseUrl } from "./url.ts";
import {
	AI_PROVIDERS,
	AI_PURPOSES,
	CARD_SIDES,
	CARD_STATUSES,
	DRAFT_SOURCES,
	EXTRACTION_STATUSES,
	FACE_MODEL_MODES,
	FACE_STATES,
	ORG_KINDS,
	PROCESS_STATUSES,
	REVIEW_KINDS,
	REVIEW_STATUSES,
	TAG_CATEGORIES,
	UI_LANGUAGES,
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

const LOGIN_METHODS = ["passphrase", "supabase"] as const;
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
const deviceSessionSchema = z.object({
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

export const apiTokenCreateSchema = z.object({
	name: z.string().trim().min(1).max(80),
	scope: z.enum(TOKEN_SCOPES),
});
export type ApiTokenCreate = z.infer<typeof apiTokenCreateSchema>;

export const apiTokenCreatedSchema = apiTokenSchema.extend({ token: z.string() });

export const duplicateScanProgressSchema = z.object({
	scanned: z.int().nonnegative(),
	total: z.int().nonnegative(),
	opened: z.int().nonnegative(),
});
export const duplicateScanSchema = duplicateScanProgressSchema.extend({
	id: z.string(),
	state: z.enum(["queued", "running", "done", "failed", "cancelled"]),
	finishedAt: z.iso.datetime().nullable(),
});
export type DuplicateScan = z.infer<typeof duplicateScanSchema>;

/**
 * What the server tells open browser tabs over `GET /api/events` (server-sent events). An event
 * says what changed and may include progress counts. Record data is fetched separately.
 */
export const serverEventSchema = z.discriminatedUnion("type", [
	/** A card moved along the background pipeline, or its content changed. */
	z.object({ type: z.literal("card"), cardId: z.string() }),
	/** A person was created or changed. */
	z.object({ type: z.literal("person"), personId: z.string() }),
	/** An organisation was created, changed, merged, unmerged or deleted. */
	z.object({ type: z.literal("organization"), organizationId: z.string() }),
	/** Tags were created, renamed, merged, deleted or put on several people at once. */
	z.object({ type: z.literal("tags") }),
	/** Questions were added to or removed from the review list. */
	z.object({ type: z.literal("review") }),
	z.object({ type: z.literal("google"), processed: z.number(), total: z.number() }),
	duplicateScanSchema.extend({ type: z.literal("duplicateScan") }),
	/** A background job is waiting. Used inside the server; clients may ignore it. */
	z.object({ type: z.literal("job") }),
	/** Something about the installation changed: the face models arrived, for one. */
	z.object({ type: z.literal("system") }),
]);
export type ServerEvent = z.infer<typeof serverEventSchema>;

/** Where face recognition stands on this installation. */
const faceModelStatusSchema = z.object({
	state: z.enum(FACE_STATES),
	mode: z.enum(FACE_MODEL_MODES),
	/** The models in use, as stored with every face. Null until they are loaded. */
	model: z.string().nullable(),
	/** The folder the model files live in, for the owner who installs them by hand. */
	modelDir: z.string(),
	/** Bytes fetched so far and in all, while downloading. */
	progress: z.object({ received: z.number().int(), total: z.number().int() }).nullable(),
	/** Why the last attempt failed, as `code: message`. See `parseFailure`. */
	error: z.string().nullable(),
});
export type FaceModelStatus = z.infer<typeof faceModelStatusSchema>;
export const faceStatusSchema = faceModelStatusSchema.extend({
	confirmed: z.object({
		current: z.number().int().nonnegative(),
		pending: z.number().int().nonnegative(),
		unmatched: z.number().int().nonnegative(),
	}),
});
export const unmatchedFaceSchema = z.object({
	faceId: z.string(),
	personId: z.string(),
	name: bilingualSchema,
	nickname: z.string(),
	cropSha: z.string().nullable(),
});
export type UnmatchedFace = z.infer<typeof unmatchedFaceSchema>;
export type FaceStatus = z.infer<typeof faceStatusSchema>;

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
	/** Present in card details when the latest change to this side is an adjustment. */
	undoAdjustmentId: z.string().optional(),
	rotation: z.number().int(),
});
export type CardImage = z.infer<typeof cardImageSchema>;

export const cardSummarySchema = z.object({
	id: z.string(),
	status: z.enum(CARD_STATUSES),
	/** Where the background work (crop, codes, faces, reading) stands. */
	processStatus: z.enum(PROCESS_STATUSES),
	extractionStatus: z.enum(EXTRACTION_STATUSES),
	/** Only present when Reset returns to the fields supplied with the pictures. */
	hasImportDraft: z.literal(true).optional(),
	personId: z.string().nullable(),
	receivedDate: z.string().nullable(),
	/** The holder's name and main organisation as the card's draft has them, for captions. */
	name: bilingualSchema,
	organization: bilingualSchema,
	createdAt: z.string(),
	updatedAt: z.string(),
	images: z.array(cardImageSchema),
});
export type CardSummary = z.infer<typeof cardSummarySchema>;

export const cardCaptureResultSchema = cardSummarySchema.extend({
	/** A missing contact was unlinked while saving this capture. */
	introducerCleared: z.literal(true).optional(),
});
export type CardCaptureResult = z.infer<typeof cardCaptureResultSchema>;

export const cardListSchema = z.object({
	items: z.array(cardSummarySchema),
	/** Pass as `cursor` to get the next page. Null on the last page. */
	nextCursor: z.string().nullable(),
});
export type CardList = z.infer<typeof cardListSchema>;

const pageQuerySchema = z.object({
	limit: z.coerce.number().int().min(1).max(200).default(50),
	cursor: entityId.optional(),
});

/** `active`: everything that is not archived. `draft`: cards still waiting to be confirmed. */
export const CARD_FILTERS = ["active", "draft", "confirmed", "archived"] as const;

export const cardFiltersSchema = z.object({
	q: z.string().trim().max(200).optional(),
	status: z.enum(CARD_FILTERS).default("active"),
	personId: z.string().min(1).optional(),
});
export const cardsQuerySchema = pageQuerySchema.extend(cardFiltersSchema.shape);
export const cardNeighboursSchema = z.object({
	previous: entityId.nullable(),
	next: entityId.nullable(),
});
export type CardsQuery = z.infer<typeof cardsQuerySchema>;

/** A QR or similar code found on a card, as decoded. */
const cardCodeSchema = z.object({
	id: z.string(),
	imageId: z.string(),
	side: z.enum(CARD_SIDES),
	format: z.string(),
	/** What the content is: vcard, mecard, url, email, phone or text. */
	kind: z.string(),
	text: z.string(),
});

/** Someone already stored who may be the holder of a card, with the evidence. */
/**
 * `likely`: worth a question to the owner (the same e-mail address, mobile number or name, or a
 * strong resemblance). `possible`: only a mild resemblance or a shared office line; listed for
 * the owner who is looking at the card, never asked about.
 */
const CANDIDATE_STRENGTHS = ["likely", "possible"] as const;
const cardCandidateSchema = personCandidateSchema.extend({
	person: personSummarySchema,
	strength: z.enum(CANDIDATE_STRENGTHS),
});
export type CardCandidate = z.infer<typeof cardCandidateSchema>;

/** Everything the review screen of one card shows. */
export const cardDetailSchema = cardSummarySchema.extend({
	cardBase: cardBaseSchema,
	processError: z.string(),
	extractionProvider: z.string(),
	extractionModel: z.string(),
	extractionError: z.string(),
	draftSource: z.enum(DRAFT_SOURCES),
	/** The working copy. Empty until something has been read or typed. */
	draft: cardDraftSchema,
	/** What the AI read, untouched by later edits. Null when nothing was read. */
	extraction: storedExtractionSchema.nullable(),
	relationship: relationshipSchema,
	codes: z.array(cardCodeSchema),
	/** Local QR omissions when the current reading has not completed. */
	omittedQrCodes: omittedQrCodesSchema,
	/** Photos of the person taken or chosen with this card. */
	photos: z.array(personPhotoSchema),
	/** Portraits printed on the card itself. */
	printedFaces: z.array(faceSchema),
	/** The person the card belongs to, once confirmed. */
	person: personSummarySchema.nullable(),
	introducer: personSummarySchema.nullable(),
	/** For a draft: people already stored who may be the holder. Never applied automatically. */
	candidates: z.array(cardCandidateSchema),
	/** Counts changes to the card's pictures; background results for an older count are dropped. */
	imageRev: z.number().int(),
	confirmedAt: z.string().nullable(),
});
export type CardDetail = z.infer<typeof cardDetailSchema>;

const savedDraftSchema = cardDraftSchema.extend({
	identities: z.array(
		cardDraftSchema.shape.identities.element.extend({
			identityId: entityId.nullable(),
			organizationId: entityId.nullable(),
		}),
	),
});

/** Omit base for last-write-wins clients such as API tokens and MCP. */
export const cardRelationshipSaveSchema = relationshipSchema.extend({
	base: relationshipSchema.optional(),
});

/** The outline and orientation of a card picture, set by hand. */
export const cardImageAdjustSchema = z.object({
	/**
	 * Card corners in pixels of the stored photo, clockwise from the top left. Null keeps the
	 * outline the picture has now.
	 */
	quad: quadSchema.nullable(),
	/** Quarter turns clockwise applied after flattening. */
	rotation: z.union([z.literal(0), z.literal(90), z.literal(180), z.literal(270)]),
});
export type CardImageAdjust = z.infer<typeof cardImageAdjustSchema>;

export const readDestinationSchema = z.strictObject({
	provider: z.enum(AI_PROVIDERS),
	baseUrl: z
		.url({ protocol: /^https?$/ })
		.max(2048)
		.refine((value) => {
			const url = parseUrl(value);
			return url !== null && !url.username && !url.password && !url.search && !url.hash;
		}, "Use a provider endpoint without credentials, query or fragment")
		.nullable(),
});
export type ReadDestination = z.infer<typeof readDestinationSchema>;

export const MAX_COMPARE_CARDS = 6;
export const compareReadingsSchema = z.strictObject({
	cardIds: z
		.array(entityId)
		.min(1)
		.max(MAX_COMPARE_CARDS)
		.refine((ids) => new Set(ids).size === ids.length, "Choose distinct cards"),
});
export const comparisonQueuedSchema = z.object({ comparisonId: entityId });
const differenceSchema = z.object({ path: z.string(), saved: z.string(), read: z.string() });
export type ReadingDifference = z.infer<typeof differenceSchema>;
const comparisonItemSchema = z.object({
	cardId: entityId,
	status: z.enum(["queued", "running", "done", "failed", "stale"]),
	reason: z.string().optional(),
	details: readingLimitSchema.optional(),
	base: cardDraftSchema.optional(),
	personId: entityId.optional(),
	baseUpdatedAt: z.string().optional(),
	identityIds: z.array(entityId).optional(),
	differences: z.array(differenceSchema).optional(),
	uncertain: cardDraftSchema.shape.uncertain.optional(),
	omittedQrCodes: omittedQrCodesSchema,
});
export type ComparisonItem = z.infer<typeof comparisonItemSchema>;
export const readingComparisonSchema = z.object({
	createdAt: z.string(),
	items: z.array(comparisonItemSchema).min(1).max(MAX_COMPARE_CARDS),
});
export type ReadingComparison = z.infer<typeof readingComparisonSchema>;

export const cardReprocessSchema = z.object({
	/** True lets the new reading replace a draft the owner has already edited. */
	replaceDraft: z.boolean().default(false),
	base: savedDraftSchema.optional(),
	destination: readDestinationSchema.optional(),
});

export function blobUrl(sha256: string): string {
	return `/api/blobs/${sha256}`;
}

const splitList = (value: unknown, separator: string): unknown =>
	typeof value === "string"
		? value
				.split(separator)
				.map((part) => part.trim())
				.filter((part) => part !== "")
		: value;

export const MAX_PEOPLE_TAG_FILTERS = 50;

/** A list written in a query string as `a,b,c`. */
const csvList = z.preprocess(
	(value) => splitList(value, ","),
	z.array(z.string()).max(MAX_PEOPLE_TAG_FILTERS).default([]),
);

export const MAX_PEOPLE_QUERY_LENGTH = 200;
export const MAX_KEYWORD_GROUPS = 8;
export const MAX_ALTERNATIVES = 8;

/**
 * Groups of alternative keywords, written in a query string as `台北|taipei,半導體|semiconductor`:
 * of each group at least one word must appear. This is how a search reaches text that may be
 * stored in either language.
 */
const keywordGroups = z.preprocess(
	(value) => {
		const groups = splitList(value, ",");
		return Array.isArray(groups) ? groups.map((group) => splitList(group, "|")) : groups;
	},
	z
		.array(z.array(z.string().max(80)).max(MAX_ALTERNATIVES))
		.max(MAX_KEYWORD_GROUPS)
		.default([]),
);
const dateParam = z.string().refine(isIsoDate, "must be a date written as YYYY-MM-DD").optional();

const nameGroupSchema = z.discriminatedUnion("kind", [
	z.object({ kind: z.literal("strokes"), count: z.number().int().positive() }),
	z.object({ kind: z.literal("letter"), letter: z.string().regex(/^[A-Z]$/) }),
	z.object({ kind: z.literal("other") }),
]);
export type NameGroup = z.infer<typeof nameGroupSchema>;

export function nameGroupKey(group: NameGroup): string {
	switch (group.kind) {
		case "strokes":
			return `s${group.count}`;
		case "letter":
			return group.letter;
		case "other":
			return "other";
	}
}

const groupKeySchema = z.string().regex(/^(?:s[1-9]\d?|[A-Z]|other)$/);
const groupsSchema = z
	.array(
		z.object({
			key: groupKeySchema,
			group: nameGroupSchema,
			count: z.number().int().positive(),
		}),
	)
	.optional();

export const PEOPLE_SORTS = ["name", "recent", "added", "last_contacted", "followup"] as const;

export const peopleQuerySchema = z.object({
	/** Keywords. Every word must appear somewhere in what is stored about the person. */
	q: z.string().trim().max(MAX_PEOPLE_QUERY_LENGTH).default(""),
	/** People who carry all of these tags. */
	tagIds: csvList,
	/** Keyword groups: every group must be found, by any one of its words. */
	any: keywordGroups,
	organizationId: z.string().min(1).optional(),
	/** People with a role at an organisation of one of these kinds. */
	orgKinds: z.preprocess(
		(value) => splitList(value, ","),
		z.array(z.enum(ORG_KINDS)).max(ORG_KINDS.length).default([]),
	),
	status: z.enum(["active", "archived"]).default("active"),
	/** The owner's own profile is kept out of the contact list unless asked for. */
	self: z.enum(["exclude", "include", "only"]).default("exclude"),
	/** `due`: follow-up date today or earlier. `scheduled`: any follow-up date. */
	followup: z.enum(["any", "due", "scheduled"]).default("any"),
	face: z.enum(["any", "with", "without"]).default("any"),
	/** Received a card from them within these dates (inclusive). */
	receivedFrom: dateParam,
	receivedTo: dateParam,
	/** Last in touch within these dates (inclusive). */
	contactedFrom: dateParam,
	contactedTo: dateParam,
	/** Never in touch, or not since before this date. */
	notContactedSince: dateParam,
	sort: z.enum(PEOPLE_SORTS).default("name"),
	limit: z.coerce.number().int().min(1).max(200).default(50),
	from: groupKeySchema.optional(),
	cursor: z
		.string()
		.regex(/^\d{1,9}$/)
		.optional(),
});
export type PeopleQuery = z.infer<typeof peopleQuerySchema>;

/**
 * The query string that selects what `query` selects. Values that are the default are left out,
 * so an address stays short and two equal searches have the same address.
 */
export function peopleQueryParams(query: Partial<PeopleQuery>): URLSearchParams {
	const params = new URLSearchParams();
	const set = (key: string, value: string | undefined, fallback = "") => {
		if (value !== undefined && value !== fallback) params.set(key, value);
	};
	// A separator inside a word would cut it in two when the address is read back.
	const word = (text: string) => text.replace(/[,|]+/g, " ").trim();
	set("q", query.q?.trim());
	set(
		"any",
		query.any
			?.map((group) =>
				group
					.map(word)
					.filter((part) => part !== "")
					.join("|"),
			)
			.filter((group) => group !== "")
			.join(","),
	);
	set("tagIds", query.tagIds?.join(","));
	set("organizationId", query.organizationId);
	set("orgKinds", query.orgKinds?.join(","));
	set("status", query.status, "active");
	set("self", query.self, "exclude");
	set("followup", query.followup, "any");
	set("face", query.face, "any");
	set("receivedFrom", query.receivedFrom);
	set("receivedTo", query.receivedTo);
	set("contactedFrom", query.contactedFrom);
	set("contactedTo", query.contactedTo);
	set("notContactedSince", query.notContactedSince);
	set("sort", query.sort, "name");
	set("limit", query.limit === undefined ? undefined : String(query.limit), "50");
	set("from", query.from);
	set("cursor", query.cursor);
	return params;
}

export const personListSchema = z.object({
	groups: groupsSchema,
	items: z.array(personSummarySchema.extend({ group: nameGroupSchema.optional() })),
	nextCursor: z.string().nullable(),
	/** How many people match in all, not only on this page. */
	total: z.number().int(),
});
export type PersonList = z.infer<typeof personListSchema>;

export const MAX_QUESTION_LENGTH = 500;

export const askRequestSchema = z.object({
	/** What to look for, in the owner's own words. */
	question: z.string().trim().min(1).max(MAX_QUESTION_LENGTH),
	limit: z.coerce.number().int().min(1).max(200).default(50),
});
export type AskRequest = z.infer<typeof askRequestSchema>;

export const askResultSchema = z.object({
	/** The filters the question was turned into. The list is asked for more pages with them. */
	query: peopleQuerySchema,
	/** How the question was read, in the owner's language. */
	understood: z.string(),
	/** True when the question could not be turned into filters and was searched word for word. */
	fallback: z.boolean(),
	people: personListSchema,
});
export type AskResult = z.infer<typeof askResultSchema>;

export const organizationsQuerySchema = z.object({
	q: z.string().trim().max(200).default(""),
	kind: z.enum(ORG_KINDS).optional(),
	sort: z.enum(["people", "name", "recent"]).default("people"),
	limit: z.coerce.number().int().min(1).max(200).default(50),
	from: groupKeySchema.optional(),
	cursor: z
		.string()
		.regex(/^\d{1,9}$/)
		.optional(),
});
export type OrganizationsQuery = z.infer<typeof organizationsQuerySchema>;

export const organizationListSchema = z.object({
	groups: groupsSchema,
	items: z.array(organizationSummarySchema.extend({ group: nameGroupSchema.optional() })),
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

/** As with organization edits, only an explicit null opts out of the stale edit check. */
export const tagUpdateSchema = tagSaveSchema.extend({
	base: tagSchema.pick({ name: true, category: true }).nullable(),
});
export type TagUpdate = z.infer<typeof tagUpdateSchema>;

/** Adds or removes one tag on many people at once (multi-select in the contact list). */
export const bulkTagSchema = z.object({
	personIds: z.array(z.string()).min(1).max(500),
	tag: tagSaveSchema,
	action: z.enum(["add", "remove"]),
});
export type BulkTag = z.infer<typeof bulkTagSchema>;

/** As many people as tags may be asked for in one go. Each is a request to the AI provider. */
export const MAX_TAG_SUGGESTION_PEOPLE = 200;

/** Asks the AI which tags the work of these people suggests, in the background. */
export const tagSuggestRequestSchema = z.object({
	personIds: z.array(z.string()).min(1).max(MAX_TAG_SUGGESTION_PEOPLE),
});

export const tagSuggestQueuedSchema = z.object({
	/** People whose suggestions are now waiting to be worked on. */
	queued: z.number().int(),
	/** People who were waiting already. */
	alreadyQueued: z.number().int(),
	/** People left out because they are archived, or were merged into someone else. */
	skipped: z.number().int(),
});
export type TagSuggestQueued = z.infer<typeof tagSuggestQueuedSchema>;

/** What asking about one person came to. */
export const tagSuggestionOutcomeSchema = z.object({
	/** The person as they are stored today: an id that was merged answers with the one kept. */
	personId: z.string(),
	/** The open question that holds the suggestions. Null when there is nothing to suggest. */
	reviewItemId: z.string().nullable(),
	tags: z.array(extractedTagSchema),
});
export type TagSuggestionOutcome = z.infer<typeof tagSuggestionOutcomeSchema>;

/** Where the suggestions asked for in the background stand. */
export const tagSuggestionStatusSchema = z.object({
	/** People whose suggestions are waiting or being worked on. */
	waiting: z.number().int(),
	/** People whose latest request was given up. */
	failedCount: z.number().int(),
	/** The newest of those, with what went wrong. */
	failed: z.array(z.object({ personId: z.string(), error: z.string(), at: z.string() })),
});
export type TagSuggestionStatus = z.infer<typeof tagSuggestionStatusSchema>;

/** How many days ahead the dashboard looks for people to get back to. */
export const DASHBOARD_UPCOMING_DAYS = 14;

/** Someone the owner meant to get back to, with what they noted for the occasion. */
const followupSchema = z.object({
	/** The day is the summary's `nextFollowupDate`. */
	person: personSummarySchema,
	note: z.string(),
});
export type Followup = z.infer<typeof followupSchema>;

/** `GET /api/dashboard`: what the first screen shows. */
export const dashboardSchema = z.object({
	/** Today where the installation is. What is due is measured against it. */
	today: z.string(),
	counts: z.object({
		/** Contacts. The owner's own profile is not one of them. */
		people: z.number().int(),
		/** Of those, the ones with a face on record. */
		peopleWithFace: z.number().int(),
		organizations: z.number().int(),
		/** Cards, archived ones not counted. */
		cards: z.number().int(),
		tags: z.number().int(),
	}),
	/** Open questions waiting for the owner. */
	review: z.object({
		total: z.number().int(),
		byKind: z.record(z.enum(REVIEW_KINDS), z.number().int()),
	}),
	followups: z.object({
		/** Due today or earlier, the longest overdue first. */
		due: z.array(followupSchema),
		dueCount: z.number().int(),
		/** Due after today, within `DASHBOARD_UPCOMING_DAYS` days, the soonest first. */
		upcoming: z.array(followupSchema),
		upcomingCount: z.number().int(),
	}),
	/** The contacts added or changed last. */
	recentPeople: z.array(personSummarySchema),
	drafts: z.object({
		/** The newest cards still waiting to be confirmed. */
		items: z.array(cardSummarySchema),
		count: z.number().int(),
		/** Of them, cards no provider has read: for want of one, or because the reading failed. */
		unread: z.object({ skipped: z.number().int(), failed: z.number().int() }),
	}),
	/** The owner's own profile, whose roles are "my cards". Null until it is made. */
	self: personSummarySchema.nullable(),
	/** False while no AI provider is chosen: cards are then typed in by hand. */
	aiConfigured: z.boolean(),
	faceState: z.enum(FACE_STATES),
});
export type Dashboard = z.infer<typeof dashboardSchema>;

/** `GET /api/settings/storage`: where the data lives and how much there is of it. */
export const storageInfoSchema = z.object({
	backend: z.enum(["local", "supabase"]),
	database: z.object({
		/** The file on the server's disk, or the address of the database. Never a password. */
		location: z.string(),
		/** Bytes the database takes. Null when the server cannot tell. */
		bytes: z.number().int().nullable(),
	}),
	files: z.object({
		/** The folder, or the storage bucket, that holds every picture. */
		location: z.string(),
		/** Stored files: a photo, its flattened card and its thumbnail are three, each kept once. */
		count: z.number().int(),
		bytes: z.number().int(),
	}),
	/** Free space on the disk the data folder is on. Null when the data is not on this machine. */
	freeBytes: z.number().int().nullable(),
	/** The largest photo the server takes. */
	maxUploadBytes: z.number().int(),
});
export type StorageInfo = z.infer<typeof storageInfoSchema>;

// ── cards, faces and photos routes ──

const uploadFileSchema = z.file().min(1);
const jsonPart = z.string().transform((text, ctx): unknown => {
	try {
		return JSON.parse(text);
	} catch {
		ctx.addIssue({ code: "custom", message: "Expected JSON" });
		return z.NEVER;
	}
});

// Reject unrepresentable fields at intake. Existing drafts, including older readings
// that need correction in the editor, must still be readable and editable.
const printedText = personEditSchema.shape.name.strict();
const printedContact = contactEditSchema
	.pick({
		kind: true,
		label: true,
		value: true,
		valueLatin: true,
		extension: true,
	})
	.strict();
const printedRole = savedDraftSchema.shape.identities.element
	.extend({
		organization: printedText,
		department: printedText,
		titles: z.array(printedText).max(ROLE_LIMITS.titles),
		contacts: z.array(printedContact).max(ROLE_LIMITS.contacts),
	})
	.strict();

export const DRAFT_LIMITS = {
	otherTexts: 100,
	otherText: 4000,
	uncertain: 100,
	path: 200,
	reason: 4000,
	bytes: 4 * 1024 ** 2,
} as const;

export const importDraftSchema = savedDraftSchema
	.extend({
		person: personEditSchema
			.pick({ name: true, reading: true, nickname: true })
			.extend({ name: printedText })
			.strict(),
		identities: z.array(printedRole).max(PERSON_LIMITS.identities),
		sharedContacts: z.array(printedContact).max(PERSON_LIMITS.contacts),
		// Validate without applying the edit schema's trim transform to printed text.
		tags: z
			.array(
				extractedTagSchema
					.extend({
						name: z
							.string()
							.max(tagEditSchema.shape.name.maxLength ?? Infinity)
							.refine((name) => name.trim() !== ""),
					})
					.strict(),
			)
			.max(PERSON_LIMITS.tags),
		otherText: z.array(z.string().max(DRAFT_LIMITS.otherText)).max(DRAFT_LIMITS.otherTexts),
		uncertain: z
			.array(
				z.strictObject({
					path: z.string().max(DRAFT_LIMITS.path),
					reason: z.string().max(DRAFT_LIMITS.reason),
				}),
			)
			.max(DRAFT_LIMITS.uncertain),
	})
	.strict()
	.refine(
		(draft) => new TextEncoder().encode(JSON.stringify(draft)).byteLength <= DRAFT_LIMITS.bytes,
		"Draft exceeds 4 MiB of UTF-8 JSON",
	);

/** A legacy base may exceed today's write limits. */
export const cardDraftSaveSchema = z.object({
	draft: importDraftSchema,
	base: savedDraftSchema.optional(),
});

const fraction = z.number().min(0).max(1);
const corner = z.strictObject({ x: fraction, y: fraction });
const outline = z.tuple([corner, corner, corner, corner]);
export const importCornersSchema = z.strictObject({
	front: outline.optional(),
	back: outline.optional(),
});

export const cardCaptureSchema = z
	.strictObject({
		front: uploadFileSchema,
		back: uploadFileSchema.optional(),
		portrait: uploadFileSchema.optional(),
		relationship: jsonPart.optional(),
		clientKey: z.string().trim().min(8).max(100).optional(),
		draft: jsonPart.pipe(importDraftSchema).optional(),
		corners: jsonPart.pipe(importCornersSchema).optional(),
		frontCropped: uploadFileSchema.optional(),
		backCropped: uploadFileSchema.optional(),
	})
	.transform(({ relationship, ...parts }, ctx) => {
		if (relationship === undefined) return { ...parts, relationship: undefined };
		const schema = parts.draft === undefined ? relationshipSchema : relationshipSchema.strict();
		const parsed = schema.safeParse(relationship);
		if (!parsed.success) {
			for (const issue of parsed.error.issues)
				ctx.addIssue({
					code: "custom",
					path: ["relationship", ...issue.path],
					message: issue.message,
				});
			return z.NEVER;
		}
		return { ...parts, relationship: parsed.data };
	})
	.superRefine((parts, ctx) => {
		if (parts.draft !== undefined) return;
		for (const part of ["corners", "frontCropped", "backCropped"] as const) {
			if (parts[part] !== undefined)
				ctx.addIssue({ code: "custom", path: [part], message: "Requires draft" });
		}
	});
export type CardCapture = z.input<typeof cardCaptureSchema>;

export const cardSideUploadSchema = z.object({ image: uploadFileSchema });
export const photoUploadSchema = z.object({ photo: uploadFileSchema });

export const readWaitingCardsSchema = z.object({ includeFailed: z.boolean() });
export const readWaitingResultSchema = z.object({ queued: z.number().int().nonnegative() });

export const cardCandidateListSchema = z.object({ items: z.array(cardCandidateSchema) });

export const cardDetachSchema = z.object({ removeAdded: z.boolean() });
export const cardDetachResultSchema = z.object({
	personId: z.string(),
	personRemoved: z.boolean(),
});

export const cardFacesSchema = z.object({
	photos: z.array(personPhotoSchema),
	printed: z.array(faceSchema),
});

export const faceAssignSchema = z.object({ personId: lookupId });
/** Omit the person for plain unassign. Otherwise only undo that person's confirmation. */
export const faceUnassignSchema = z.strictObject({
	rejectPersonId: faceAssignSchema.shape.personId.optional(),
});
export type FaceUnassign = z.infer<typeof faceUnassignSchema>;
export const faceRejectSchema = z.object({
	personIds: z.array(lookupId).min(1).max(50),
});
export const avatarSetSchema = z.object({ faceId: lookupId.nullable() });

const faceCandidateSchema = z.object({
	personId: z.string(),
	similarity: z.number(),
	faceId: z.string(),
});
export type FaceCandidate = z.infer<typeof faceCandidateSchema>;

export const faceSuggestionSchema = z.object({
	faceId: z.string(),
	candidates: z.array(faceCandidateSchema),
});
export const photoResultSchema = z.object({
	photo: personPhotoSchema,
	suggestions: z.array(faceSuggestionSchema),
});
export type PhotoResult = z.infer<typeof photoResultSchema>;

export const faceSearchResultSchema = z.object({
	faces: z.array(
		faceSchema.pick({ box: true, score: true }).extend({
			candidates: z.array(faceCandidateSchema),
		}),
	),
});
export type FaceSearchResult = z.infer<typeof faceSearchResultSchema>;

// ── people, organisations, tags, review, search, dashboard, settings routes ──

/** Decode before checking the body shape so malformed JSON also gets a validation issue. */
export const jsonTextSchema = z.string().transform((text, ctx): unknown => {
	try {
		return JSON.parse(text);
	} catch {
		ctx.addIssue({ code: "custom", message: "Expected valid JSON" });
		return z.NEVER;
	}
});

/** GET /api/self returns a null person until the owner creates an active profile. */
export const selfSchema = z.object({ person: personDetailSchema.nullable() });

export const contactedSchema = z.object({
	date: dateParam.nullable(),
	/** Complete only the reminder the owner saw. Missing or null just logs the contact. */
	followup: z.object({ date: dateParam.unwrap(), note: z.string().max(2000) }).nullish(),
});
export type Contacted = z.infer<typeof contactedSchema>;

/** Keep cards as unassigned drafts unless the owner explicitly asks to erase them too. */
export const deletePersonResultSchema = z.object({ googleStopped: z.int().nonnegative() });
export const deletePersonSchema = z.strictObject({ deleteCards: z.boolean().default(false) });

export const mergeRequestSchema = z.object({ mergedId: lookupId });

export const unmergeRequestSchema = z.object({ mergeId: lookupId.optional() });

/** Both merge and unmerge identify the pair. The undo history stays on the server. */
export const mergeResultSchema = mergeRequestSchema.extend({
	...unmergeRequestSchema.shape,
	keptId: z.string(),
	inheritedStoppedGoogleLink: z.literal(true).optional(),
	googleContactDeleted: z.literal(true).optional(),
	keptLaterAdditions: z.literal(true).optional(),
	skippedCardLinks: z.literal(true).optional(),
	selfNotRestored: z.literal(true).optional(),
	noteNeedsReview: z.literal(true).optional(),
	fieldsErased: z.literal(true).optional(),
	keptTags: z.array(z.string()).optional(),
	keptRejections: z.array(z.string()).optional(),
});
export type MergeResult = z.infer<typeof mergeResultSchema>;

export const roleBaseSchema = z.strictObject({ baseUpdatedAt: z.string().trim().min(1) });
export const roleUndoSchema = roleBaseSchema.extend(unmergeRequestSchema.shape);
export const roleMergeSchema = roleBaseSchema.extend(mergeRequestSchema.shape);
export const roleMergeResultSchema = mergeResultSchema.extend({
	updatedAt: z.string(),
	organizationsDiffer: z.boolean(),
	organizationMerge: mergeResultSchema.nullable(),
});

export const bulkTagResultSchema = z.object({ tag: tagSchema, changed: z.array(z.string()) });

export const tagSuggestClearedSchema = z.object({ cleared: z.int().nonnegative() });

export const reviewQuerySchema = pageQuerySchema.extend({
	status: z.enum(REVIEW_STATUSES).default("open"),
	kind: z.enum([...REVIEW_KINDS, "google"]).optional(),
});
export type ReviewQuery = z.infer<typeof reviewQuerySchema>;

/** Compare scalars strictly and tag selections as sets, ignoring order and repeated IDs. */
export function sameSettingField(a: unknown, b: unknown) {
	if (a === b) return true;
	if (!Array.isArray(a) || !Array.isArray(b)) return false;
	const left = new Set(a);
	const right = new Set(b);
	return left.size === right.size && a.every((id) => right.has(id));
}

export const preferencesSchema = z.object({
	/** Country assumed for phone numbers printed without a country code. */
	defaultRegion: z
		.string()
		.refine(isSupportedCountry, "must be an ISO 3166-1 alpha-2 country code")
		.default("TW"),
	language: z.enum(UI_LANGUAGES).default("zh-TW"),
	showLocalNumbers: z.boolean().default(false),
});
export type Preferences = z.infer<typeof preferencesSchema>;

/**
 * Two thresholds, because a resemblance has two uses. Measured on the fixture portraits, 4 of 501
 * pairs of different people reach 0.363 and none reaches 0.5; of 27 pairs of the same person all
 * reach 0.363 and 19 reach 0.5. So with a few hundred people stored, almost every new face
 * resembles somebody at 0.363: enough to list where the owner is looking, too weak to interrupt.
 */
export const faceSettingsSchema = z.object({
	/**
	 * Cosine similarity from which a stored person is offered as a possible match: listed where the
	 * owner is looking, and counted as support when other details point to the same person.
	 */
	suggestThreshold: z.number().min(0).max(1).default(0.363),
	/**
	 * Cosine similarity from which a resemblance alone is put to the owner as a question. Still
	 * never applied without the owner.
	 */
	strongThreshold: z.number().min(0).max(1).default(0.5),
});
export type FaceSettings = z.infer<typeof faceSettingsSchema>;

export const aiMonthSchema = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, "Expected YYYY-MM");
export const aiUsageQuerySchema = z.strictObject({ month: aiMonthSchema.optional() });

export const aiLimitValuesSchema = z.strictObject({
	monthlyCalls: z.int().nonnegative().nullable(),
	monthlyTokens: z.int().nonnegative().nullable(),
	warningPercent: z.int().min(1).max(100),
});
export const aiLimitsInputSchema = aiLimitValuesSchema.extend({
	/** Only explicit null skips the comparison. A partial base must never acquire defaults. */
	base: aiLimitValuesSchema.nullable(),
});
export type AiLimitsInput = z.infer<typeof aiLimitsInputSchema>;
export const aiLimitsSchema = aiLimitValuesSchema.extend({
	monthlyCalls: aiLimitValuesSchema.shape.monthlyCalls.default(null),
	monthlyTokens: aiLimitValuesSchema.shape.monthlyTokens.default(null),
	warningPercent: aiLimitValuesSchema.shape.warningPercent.default(80),
});
export type AiLimits = z.infer<typeof aiLimitsSchema>;

const aiTotalsSchema = z.object({
	requests: z.int().nonnegative(),
	calls: z.int().nonnegative(),
	inputTokens: z.int().nonnegative(),
	outputTokens: z.int().nonnegative(),
});
export type AiTotals = z.infer<typeof aiTotalsSchema>;
const quotaState = z.enum(["ok", "warning", "exceeded"]);
export const aiUsageSchema = z.object({
	month: aiMonthSchema,
	resetsAt: z.iso.datetime(),
	limits: aiLimitsSchema,
	state: z.object({ calls: quotaState, tokens: quotaState }),
	totals: aiTotalsSchema,
	byPurpose: z.array(aiTotalsSchema.extend({ purpose: z.enum(AI_PURPOSES) })),
	byModel: z.array(aiTotalsSchema.extend({ provider: z.enum(AI_PROVIDERS), model: z.string() })),
	months: z.array(aiTotalsSchema.extend({ month: aiMonthSchema })).length(12),
});
export type AiUsage = z.infer<typeof aiUsageSchema>;

// A base is the stored configuration verbatim, before any edits or input normalization.
export const aiBaseSchema = z.strictObject({
	provider: z.enum(AI_PROVIDERS).nullable(),
	model: z.string().max(200),
	baseUrl: z.url({ protocol: /^https?$/ }).nullable(),
});
export type AiBase = z.infer<typeof aiBaseSchema>;

export const aiSettingsInputSchema = z.object({
	provider: aiBaseSchema.shape.provider,
	model: z.string().trim().max(200),
	baseUrl: z
		.union([aiBaseSchema.shape.baseUrl, z.literal("")])
		.transform((value) => (value === "" ? null : value)),
	/** A new key replaces the stored one; `null` keeps it only at the same provider and URL; an empty string removes it. */
	apiKey: z.string().max(500).nullable(),
});
export type AiSettingsInput = z.infer<typeof aiSettingsInputSchema>;
export const aiSettingsPutSchema = aiSettingsInputSchema.extend({ base: aiBaseSchema.nullable() });

type AiServer = Pick<AiSettingsInput, "provider" | "baseUrl">;

/** URL parsing folds scheme and host case but preserves case-sensitive paths. Drafts may be incomplete. */
export function sameAiServer(saved: AiServer, next: AiServer): boolean {
	if (saved.provider !== next.provider) return false;
	if (saved.baseUrl === null || next.baseUrl === null) return saved.baseUrl === next.baseUrl;
	try {
		const normalize = (url: string) => new URL(url).href.replace(/\/+$/, "");
		return normalize(saved.baseUrl) === normalize(next.baseUrl);
	} catch {
		return false;
	}
}

// Stored settings have defaults for older installations. PUT replaces the complete section.
export const preferencesInputSchema = z.strictObject({
	defaultRegion: preferencesSchema.shape.defaultRegion.removeDefault(),
	language: preferencesSchema.shape.language.removeDefault(),
	showLocalNumbers: preferencesSchema.shape.showLocalNumbers,
});
export const preferencesPutSchema = preferencesInputSchema.extend({
	base: preferencesInputSchema.nullable(),
});
export const faceSettingsInputSchema = z
	.strictObject({
		suggestThreshold: faceSettingsSchema.shape.suggestThreshold.removeDefault(),
		strongThreshold: faceSettingsSchema.shape.strongThreshold.removeDefault(),
	})
	.refine((value) => value.suggestThreshold <= value.strongThreshold, {
		path: ["strongThreshold"],
		message: "Must be at least the suggestion threshold",
	});

export const faceSettingsPutSchema = faceSettingsInputSchema.safeExtend({
	base: faceSettingsInputSchema.nullable(),
});

const pairSummarySchema = z.object({
	count: z.int().nonnegative(),
	min: z.number().nullable(),
	median: z.number().nullable(),
	max: z.number().nullable(),
});

export const calibrationRule = { people: 5, different: 100, missPercent: 5 } as const;

export const faceCalibrationSchema = z.object({
	model: z.string(),
	current: faceSettingsSchema,
	peopleWithMultipleFaces: z.int().nonnegative(),
	same: pairSummarySchema,
	different: pairSummarySchema,
	differentTotal: z.int().nonnegative(),
	/** Null when every different-person pair is included. Overlaps count only once. */
	sample: z.object({ seed: z.int(), random: z.int(), nearest: z.int() }).nullable(),
	rows: z
		.array(
			z.object({
				threshold: z.number(),
				missed: z.int().nonnegative(),
				falseMatches: z.int().nonnegative(),
			}),
		)
		.length(31),
	suggestion: faceSettingsInputSchema.nullable(),
	reason: z.enum(["insufficient", "tooManyMisses", "falseMatchesRemain"]).nullable(),
});
export type FaceCalibration = z.infer<typeof faceCalibrationSchema>;

export const calibrationJobSchema = z.object({
	id: z.string(),
	status: z.enum(["queued", "running", "done", "cancelled", "failed"]),
	progress: z.number().min(0).max(1),
	report: faceCalibrationSchema.nullable(),
});
export type CalibrationJob = z.infer<typeof calibrationJobSchema>;

export const aiSettingsViewSchema = z.object({
	provider: z.enum(AI_PROVIDERS).nullable(),
	model: z.string(),
	baseUrl: z.string().nullable(),
	hasApiKey: z.boolean(),
	fromEnvironment: z.boolean(),
});
export type AiSettingsView = z.infer<typeof aiSettingsViewSchema>;

export const aiModelsInputSchema = aiSettingsInputSchema
	.pick({ baseUrl: true, apiKey: true })
	.extend({
		provider: z.enum(AI_PROVIDERS),
	});
export type AiModelsInput = z.infer<typeof aiModelsInputSchema>;

export const aiModelsResultSchema = z.object({
	provider: z.enum(AI_PROVIDERS),
	models: z.array(z.string()),
});

const releaseCheckBase = z.object({
	current: z.string(),
	checkedAt: z.iso.datetime(),
});
export const releaseCheckSchema = z.discriminatedUnion("result", [
	releaseCheckBase.extend({ result: z.enum(["none", "unknown"]) }),
	releaseCheckBase.extend({
		result: z.enum(["newer", "same", "ahead"]),
		latest: z.object({
			tag: z.string(),
			version: z.string(),
			publishedAt: z.iso.datetime({ offset: true }),
			url: z.url(),
		}),
	}),
]);
export type ReleaseCheck = z.infer<typeof releaseCheckSchema>;

export const SIGNATURE_LIMIT = 1000;
export const SIGNATURE_COUNT = 5;
// Stored history must already be in the writer's format. Never repair a future or
// damaged row by stripping fields, trimming entries or supplying a missing list.
const signatureText = z
	.string()
	.min(1)
	.refine((text) => text.length <= SIGNATURE_LIMIT)
	.refine((text) => text === text.trim());
export const signatureInputSchema = z.strictObject({ text: z.string().trim().pipe(signatureText) });
export const followupSignaturesSchema = z.strictObject({
	signatures: z
		.array(signatureText)
		.max(SIGNATURE_COUNT)
		.refine((list) => new Set(list).size === list.length),
});
export const signatureHistorySchema = z.union([
	followupSignaturesSchema,
	z.strictObject({ unreadable: z.literal(true) }),
]);

export const followupWordingSchema = z.strictObject({ enabled: z.boolean() });
export const followupWordingPutSchema = followupWordingSchema.extend({
	base: followupWordingSchema.nullable(),
});

const letterText = z.string().refine((text) => !text.includes("\0"));
export const wordingSchema = z.strictObject({
	subject: letterText.refine((text) => text.length <= 200),
	message: letterText
		.refine((text) => text.length <= 4000)
		.refine((text) => text.trim().length > 0),
});
export const wordingRequestSchema = z.strictObject({
	language: z.enum(UI_LANGUAGES),
	subject: z.string().trim().pipe(wordingSchema.shape.subject),
	message: z.string().trim().pipe(wordingSchema.shape.message),
});
export type WordingRequest = z.infer<typeof wordingRequestSchema>;

// Bind the browser's confirmation to the exact destination, even across a settings change.
export function wordingDestination({ provider, baseUrl }: ReadDestination) {
	return encodeURIComponent(JSON.stringify([provider, baseUrl]));
}

export const settingsSchema = z.object({
	version: z.string(),
	timeZone: z.string(),
	followupWording: followupWordingSchema,
	line: lineViewSchema,
	preferences: preferencesSchema,
	ai: aiSettingsViewSchema,
	aiModels: z.record(
		z.enum(AI_PROVIDERS),
		z.object({
			default: z.string().nullable(),
			suggested: z.array(
				z.object({ id: z.string(), note: z.object({ zh: z.string(), en: z.string() }) }),
			),
		}),
	),
	face: faceSettingsSchema,
	faceModels: faceStatusSchema,
});
export type Settings = z.infer<typeof settingsSchema>;

export const aiCheckResultSchema = z.object({
	ok: z.literal(true),
	provider: z.enum(AI_PROVIDERS),
	model: z.string(),
	latencyMs: z.int().nonnegative(),
});

// ── exports, calendar feed, print and digital card routes ──

// Entries are trimmed, as in v0.1.0, so `a, b` lists both; a blank entry is still refused.
// Single ID fields are never trimmed (see lookupId).
const outputIdList = (max: number) => z.array(z.string().trim().pipe(lookupId)).min(1).max(max);
const outputIds = (max: number) =>
	z.preprocess(
		(value) => (typeof value === "string" ? value.split(",") : value),
		outputIdList(max),
	);
const outputFlag = z.enum(["0", "1"]);
const exportScript = z.enum(["local", "latin"]).optional();

/** Selection covers the whole list, regardless of the current page. */
export const exportQuerySchema = peopleQuerySchema.omit({ from: true }).extend({
	ids: outputIds(5000).optional(),
});
export type ExportQuery = z.infer<typeof exportQuerySchema>;

export const googleCsvQuerySchema = exportQuerySchema.extend({ prefer: exportScript });
export type GoogleCsvQuery = z.infer<typeof googleCsvQuerySchema>;

export const identityVCardQuerySchema = z.object({
	version: z.enum(["3.0", "4.0"]).default("3.0"),
	audience: z.enum(["owner", "public"]).default("public"),
});
export type IdentityVCardQuery = z.infer<typeof identityVCardQuerySchema>;

export const personVCardQuerySchema = identityVCardQuerySchema.extend({
	audience: z.enum(["owner", "public"]).default("owner"),
	layout: z.enum(["person", "identity"]).default("person"),
	extension: z.enum(["label", "pause", "android"]).default("label"),
	photos: outputFlag.default("0"),
	prefer: exportScript,
});
export type PersonVCardQuery = z.infer<typeof personVCardQuerySchema>;
export const vCardExportQuerySchema = exportQuerySchema.extend(personVCardQuerySchema.shape);
export type VCardExportQuery = z.infer<typeof vCardExportQuerySchema>;

// A JSON selection is always an array, even for a single person.
const selection = { ids: outputIdList(5000).optional() };
export const exportBodySchema = exportQuerySchema.extend(selection);
export const googleCsvBodySchema = googleCsvQuerySchema.extend(selection);
export const vCardExportBodySchema = vCardExportQuerySchema.extend(selection);

/** The secret is excluded from backups. Create a new subscription after a restore. */
export const calendarFeedStatusSchema = z.object({ enabled: z.boolean() });
/** Returned only when the owner creates or replaces the link. */
export const calendarFeedCreatedSchema = z.object({ url: z.url({ protocol: /^https?$/ }) });

const cardSize = z.enum(["90x54", "91x55", "88.9x50.8", "85x55", "85.6x54"]).default("90x54");

export const scanSheetQuerySchema = z.object({
	cards: outputIds(200),
	paper: z.enum(["A4", "Letter"]).default("A4"),
	size: cardSize,
	backs: z.enum(["none", "beside", "duplex"]).default("none"),
	cropMarks: outputFlag.default("1"),
	copies: z.coerce.number().int().min(1).max(20).default(1),
});
export type ScanSheetQuery = z.infer<typeof scanSheetQuerySchema>;

export const cardSvgQuerySchema = z.object({
	template: z.enum(["classic", "modern", "minimal"]).default("classic"),
	script: z.enum(["both", "local", "latin"]).default("both"),
	size: cardSize,
	accent: z
		.string()
		.regex(/^#[a-fA-F0-9]{6}$/)
		.default("#1e3a8a"),
	photo: outputFlag.default("0"),
});
export type CardSvgQuery = z.infer<typeof cardSvgQuerySchema>;
export const cardSheetQuerySchema = cardSvgQuerySchema.extend({
	paper: scanSheetQuerySchema.shape.paper,
	cropMarks: scanSheetQuerySchema.shape.cropMarks,
	count: z.coerce.number().int().min(1).max(100).optional(),
});
export type CardSheetQuery = z.infer<typeof cardSheetQuerySchema>;
export const cardPngQuerySchema = cardSvgQuerySchema.extend({
	dpi: z.coerce.number().int().min(72).max(1200).default(300),
});

export const qrSvgQuerySchema = cardSvgQuerySchema.pick({ size: true, script: true });
export const qrPixelsSchema = z.coerce.number().int().min(240).max(2048).default(1024);

export const selfCardsSchema = z.object({
	person: z
		.object({
			id: z.string(),
			name: bilingualSchema,
			roles: z.array(
				z.object({
					identityId: z.string(),
					organization: bilingualSchema,
					department: bilingualSchema,
					titles: z.array(bilingualSchema),
					isCurrent: z.boolean(),
					svgUrl: z.string(),
					pngUrl: z.string(),
					vCardUrl: z.string(),
				}),
			),
		})
		.nullable(),
});
export type SelfCards = z.infer<typeof selfCardsSchema>;

// ── backup, restore and import routes ──

const nonnegativeCount = z.int().nonnegative();
const fileHash = z.string().regex(/^[a-f0-9]{64}$/);

export const backupQuerySchema = z.object({ photos: z.enum(["1", "0"]).default("1") });

export const backupManifestSchema = z.object({
	format: z.literal("my-network-backup"),
	version: z.literal(1),
	createdAt: z.iso.datetime(),
	appVersion: z.string().min(1),
	schemaVersion: z.string().min(1),
	tables: z.array(z.object({ name: z.string(), rows: nonnegativeCount, sha256: fileHash })),
	blobs: z.object({ count: nonnegativeCount, bytes: nonnegativeCount }),
	missingBlobs: z.array(fileHash),
});
export type BackupManifest = z.infer<typeof backupManifestSchema>;

export const backupInspectionSchema = backupManifestSchema.extend({
	/** When present, restore migrates from schemaVersion to this version. */
	upgradeTo: z.string().min(1).optional(),
	uploadId: z.string().regex(/^[A-Za-z0-9_-]{22}$/),
	expiresAt: z.iso.datetime(),
});

export const restoreRequestSchema = z.object({ uploadId: z.string().min(1) });

export const restoreReportSchema = z.object({
	clearedProfiles: z.array(z.string()).optional(),
	createdAt: z.iso.datetime(),
	appVersion: z.string(),
	rows: z.record(z.string(), nonnegativeCount),
	blobsWritten: nonnegativeCount,
	blobsSkipped: nonnegativeCount,
	missingBlobs: nonnegativeCount,
	picturesIncluded: z.boolean(),
	aiKeyCleared: z.boolean(),
	googleCredentialsCleared: z.boolean(),
});
export type RestoreReport = z.infer<typeof restoreReportSchema>;

const importPosition = z.int().positive();
const importEncoding = z.enum([
	"utf-8",
	"big5",
	"gb18030",
	"shift_jis",
	"euc-kr",
	"utf-16le",
	"utf-16be",
]);

export const IMPORT_ORGANIZATION_LIMIT = 100;
/** One optional selection per file role, in preview order. Null keeps name matching. */
const organizationIds = z.array(entityId.nullable()).max(IMPORT_ORGANIZATION_LIMIT).optional();

const importDecisionSchema = z.discriminatedUnion("action", [
	z.object({ position: importPosition, action: z.literal("new"), organizationIds }),
	z.object({ position: importPosition, action: z.literal("skip") }),
	z.object({
		position: importPosition,
		action: z.literal("merge"),
		organizationIds,
		personId: entityId,
	}),
]);
export type ImportDecision = z.infer<typeof importDecisionSchema>;

export const importPreviewRequestSchema = z.object({
	file: z.file().min(1),
	encoding: importEncoding.optional(),
});
const importDecisions = z
	.array(importDecisionSchema)
	.refine(
		(items) => new Set(items.map((item) => item.position)).size === items.length,
		"Choose only one action per contact",
	);
export const importApplyRequestSchema = importPreviewRequestSchema.extend({
	/** Echo the preview fingerprint. It covers both the file bytes and effective encoding. */
	fileSha256: fileHash,
	decisions: importDecisions.max(20_000),
});

export const importPreviewSchema = z.object({
	fileSha256: fileHash,
	format: z.enum(["vcard", "google-csv", "outlook-csv", "my-network-csv", "generic-csv"]),
	encoding: importEncoding,
	unmappedColumns: z.array(z.string()),
	contacts: z.array(
		z.object({
			position: importPosition,
			summary: z.object({
				name: bilingualSchema,
				tags: z.array(z.string()).optional(),
				roles: z.array(
					z.object({
						organizationMatch: organizationSummarySchema.pick({ id: true, name: true }).optional(),
						organization: bilingualSchema,
						department: bilingualSchema.optional(),
						title: bilingualSchema,
						isCurrent: z.boolean(),
					}),
				),
				phone: z.string(),
				email: z.string(),
			}),
			counts: z.object({
				roles: nonnegativeCount,
				contacts: nonnegativeCount,
				tags: nonnegativeCount,
				photo: z.boolean(),
				note: z.boolean(),
			}),
			extras: z.array(z.object({ label: z.string(), value: z.string() })),
			skipped: z.array(z.string()),
			candidates: z.array(
				personCandidateSchema.pick({ personId: true, reasons: true }).extend({
					displayName: z.string(),
					headline: personSummarySchema.shape.headline,
				}),
			),
			/** One other matching position, even for the first member of a duplicate group. */
			duplicatePosition: importPosition.nullable(),
		}),
	),
});
export type ImportPreview = z.infer<typeof importPreviewSchema>;

// Deletion is an outcome only. A submitted merge still needs an actual ID.
export const deletedImportPerson = { personId: null, reason: "deleted" } as const;
const deletedPersonSchema = z.object({ personId: z.null(), reason: z.literal("deleted") });
const importedPerson = z.union([
	z.object({ position: importPosition, personId: z.string() }),
	deletedPersonSchema.extend({ position: importPosition }),
]);
export type ImportedPerson = z.infer<typeof importedPerson>;
export const IMPORT_LINK_LIMIT = 500;
export const importLinksSchema = z.array(importedPerson).max(IMPORT_LINK_LIMIT);

export const googleImportPreviewSchema = z.object({
	previewId: z.string(),
	contacts: z.array(
		importPreviewSchema.shape.contacts.element.extend({
			sharedWork: z.literal(true).optional(),
		}),
	),
});
export type GoogleImportPreview = z.infer<typeof googleImportPreviewSchema>;
export const googleImportApplySchema = z.strictObject({
	previewId: z.string().min(1),
	decisions: importDecisions,
});
export type GoogleImportApply = z.infer<typeof googleImportApplySchema>;
export const storedGoogleApplySchema = googleImportApplySchema.extend({
	decisions: z.array(
		z.union([
			importDecisionSchema,
			deletedPersonSchema.extend({
				position: importPosition,
				action: z.literal("merge"),
				organizationIds,
			}),
		]),
	),
});
export type StoredGoogleApply = z.infer<typeof storedGoogleApplySchema>;

export const importReportSchema = z.object({
	notices: z
		.array(
			z.object({
				position: importPosition,
				reason: z.enum(["google_changed", "resource_linked", "person_linked", "person_stopped"]),
			}),
		)
		.optional(),
	created: z.array(importedPerson),
	merged: z.array(importedPerson),
	skipped: z.array(importPosition),
	failed: z.array(
		z.object({
			position: importPosition,
			message: z.string(),
			reason: z.literal("organization_missing").optional(),
		}),
	),
});
export type ImportReport = z.infer<typeof importReportSchema>;

const googleImportJob = z.object({
	error: z.enum(ERROR_CODES).optional(),
	reason: z.string().nullable().optional(),
	count: z.int().nonnegative().optional(),
	report: importReportSchema.optional(),
});
export const googleImportJobSchema = z.discriminatedUnion("status", [
	googleImportJob.extend({
		status: z.enum(["queued", "running", "failed"]),
		cancelled: z.never().optional(),
		saved: z.never().optional(),
	}),
	googleImportJob.extend({
		status: z.literal("done"),
		cancelled: z.boolean(),
		saved: z.int().nonnegative().optional(),
	}),
]);
