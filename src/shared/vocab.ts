/**
 * Closed vocabularies shared by the database, the AI contract, the API and the UI.
 * Display labels live in the web i18n catalogue; only stable identifiers live here.
 */

/** What kind of body an organisation is. A person's identity type follows from this plus `isPrimary`. */
export const ORG_KINDS = [
	"company",
	"association",
	"guild",
	"foundation",
	"academic",
	"government",
	"nonprofit",
	"other",
] as const;
export type OrgKind = (typeof ORG_KINDS)[number];

export const CONTACT_KINDS = [
	"mobile",
	"phone",
	"fax",
	"email",
	"address",
	"website",
	"line",
	"wechat",
	"whatsapp",
	"telegram",
	"facebook",
	"instagram",
	"linkedin",
	"x",
	"other",
] as const;
export type ContactKind = (typeof CONTACT_KINDS)[number];

export const PHONE_KINDS: readonly ContactKind[] = ["mobile", "phone", "fax"];

export const TAG_CATEGORIES = [
	"industry",
	"function",
	"region",
	"expertise",
	"relationship",
	"custom",
] as const;
export type TagCategory = (typeof TAG_CATEGORIES)[number];

/**
 * The kinds of tag that describe someone's work, which is what a business card can support. How
 * the owner knows a person (`relationship`) and the owner's own groupings (`custom`) are never
 * suggested by the AI.
 */
export const DESCRIPTIVE_TAG_CATEGORIES = [
	"industry",
	"function",
	"region",
	"expertise",
] as const satisfies readonly TagCategory[];
export type DescriptiveTagCategory = (typeof DESCRIPTIVE_TAG_CATEGORIES)[number];

/** Relationship tags created on first start so the owner has the usual choices ready. */
export const DEFAULT_RELATIONSHIP_TAGS: readonly string[] = ["客戶", "供應商", "合作夥伴", "朋友"];

export const CARD_SIDES = ["front", "back"] as const;
export type CardSide = (typeof CARD_SIDES)[number];

export const CARD_STATUSES = ["draft", "confirmed", "archived"] as const;
export type CardStatus = (typeof CARD_STATUSES)[number];

/** Where the background pipeline for a card stands. `ready` means the draft can be reviewed. */
export const PROCESS_STATUSES = ["queued", "running", "ready", "failed"] as const;
export type ProcessStatus = (typeof PROCESS_STATUSES)[number];

/** Where the automatic reading of a card stands. `skipped` means no provider or no remaining quota. */
export const EXTRACTION_STATUSES = ["pending", "running", "done", "failed", "skipped"] as const;
export type ExtractionStatus = (typeof EXTRACTION_STATUSES)[number];

/**
 * Where a card's draft came from: nothing yet, the card's own QR code, the AI reading, or the
 * owner's hand. Once it is the owner's, an automatic reading no longer replaces it.
 */
export const DRAFT_SOURCES = ["none", "qr", "ai", "owner"] as const;
export type DraftSource = (typeof DRAFT_SOURCES)[number];

/**
 * How the face models get onto the machine: fetched when missing, used only if someone installed
 * them, or not used at all.
 */
export const FACE_MODEL_MODES = ["auto", "manual", "off"] as const;
export type FaceModelMode = (typeof FACE_MODEL_MODES)[number];

/** Where face recognition stands. `missing` and `failed` leave everything else working. */
export const FACE_STATES = ["off", "missing", "downloading", "ready", "failed"] as const;
export type FaceState = (typeof FACE_STATES)[number];

export const PERSON_STATUSES = ["active", "merged", "archived"] as const;
export type PersonStatus = (typeof PERSON_STATUSES)[number];

export const GOOGLE_CONTACT_REVIEW_KINDS = [
	"google_conflict",
	"google_deleted",
	"google_update",
] as const;
export const GOOGLE_REVIEW_KINDS = [...GOOGLE_CONTACT_REVIEW_KINDS, "google_merged"] as const;
export function isGoogleReview(kind: ReviewKind): kind is (typeof GOOGLE_REVIEW_KINDS)[number] {
	return GOOGLE_REVIEW_KINDS.some((value) => value === kind);
}
export const REVIEW_KINDS = [
	"field_uncertain",
	"duplicate_person",
	"duplicate_role",
	"face_match",
	"tag_suggestion",
	...GOOGLE_REVIEW_KINDS,
	"title_history",
] as const;
export type ReviewKind = (typeof REVIEW_KINDS)[number];

export const REVIEW_STATUSES = ["open", "resolved", "dismissed"] as const;
export type ReviewStatus = (typeof REVIEW_STATUSES)[number];

export const AI_PURPOSES = ["card_read", "search", "tags", "probe", "models", "eval"] as const;
export type AiPurpose = (typeof AI_PURPOSES)[number];

export const AI_PROVIDERS = ["gemini", "anthropic", "openai", "openai-compatible"] as const;
export type AiProvider = (typeof AI_PROVIDERS)[number];

export const UI_LANGUAGES = ["zh-TW", "en"] as const;
export type UiLanguage = (typeof UI_LANGUAGES)[number];
