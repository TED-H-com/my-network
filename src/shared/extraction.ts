import { z } from "zod";
import { type Bilingual, bilingualSchema } from "./bilingual.ts";
import { CONTACT_KINDS, ORG_KINDS, TAG_CATEGORIES } from "./vocab.ts";

/**
 * The reading of one business card.
 *
 * This is the single contract between the AI providers, the review screen and the confirm step.
 * Every provider must return exactly this shape; everything after the provider call (validation,
 * the draft the owner edits, the records written on confirm) is provider-independent.
 *
 * Design rules that the shape enforces:
 * - Every string is required. An absent value is the empty string, never a placeholder, so the
 *   shape stays inside the structured-output subset that all four providers accept.
 * - Names, organisations, departments, titles and addresses are two-sided (`local` / `latin`) so
 *   Chinese and English printed on the same card are both kept, side by side.
 * - A person has a list of identities, and an identity has a list of titles, so several
 *   organisations and several titles are never squeezed into one text field.
 */

const extractedContactSchema = z.object({
	kind: z.enum(CONTACT_KINDS).describe("What this contact detail is."),
	label: z
		.string()
		.describe(
			'The label printed next to it, verbatim, e.g. "TEL", "手機", "Direct". Empty if none.',
		),
	value: z
		.string()
		.describe(
			"The value exactly as printed. For an address: the non-Latin-script address (中文/日本語), or empty if the card has only a Latin-script address.",
		),
	valueLatin: z
		.string()
		.describe(
			"Only for an address that is printed in Latin script: that address exactly as printed. Empty otherwise.",
		),
	extension: z
		.string()
		.describe("Phone extension digits only, e.g. 分機 123 → 123. Empty if none."),
});
export type ExtractedContact = z.infer<typeof extractedContactSchema>;

const extractedIdentitySchema = z.object({
	organization: bilingualSchema.describe("Organisation name in each script as printed."),
	organizationKind: z
		.enum(ORG_KINDS)
		.describe('Kind of organisation. Use "other" unless the name or card makes the kind plain.'),
	department: bilingualSchema.describe("Department or division in each script as printed."),
	titles: z
		.array(bilingualSchema)
		.describe("Every job title the person holds in this organisation, one entry per title."),
	contacts: z
		.array(extractedContactSchema)
		.describe("Contact details that belong to this organisation or role."),
});
export type ExtractedIdentity = z.infer<typeof extractedIdentitySchema>;

export const extractedTagSchema = z.object({
	name: z.string(),
	category: z.enum(TAG_CATEGORIES),
});
export type ExtractedTag = z.infer<typeof extractedTagSchema>;

const uncertainFieldSchema = z.object({
	path: z
		.string()
		.describe(
			'Which value is in doubt, e.g. "person.name.local", "identities[0].titles[1].latin", "identities[0].contacts[2].value", "sharedContacts[0].value".',
		),
	reason: z.string().describe("Why it could not be read with confidence, in one short sentence."),
});
export type UncertainField = z.infer<typeof uncertainFieldSchema>;

/**
 * Reasons the server itself gives for doubting a value, as opposed to the sentences a model
 * writes. They start with `@` so the app can show them in the owner's language, and may carry a
 * value after a colon: `@qr_mismatch:王大明`.
 */
export const CHECK_REASONS = {
	walletNameOrder: "@wallet_name_order",
	invalidEmail: "@invalid_email",
	invalidPhone: "@invalid_phone",
	invalidTaxId: "@invalid_tax_id",
	conflictingTaxIds: "@conflicting_tax_ids",
	invalidUrl: "@invalid_url",
	/**
	 * The field holds what was read from the print. The card's QR code gives a value that is close
	 * to it but not the same; that value is the detail.
	 */
	qrMismatch: "@qr_mismatch",
	/**
	 * The field holds the value from the card's QR code, because the print was read as something
	 * one or two characters away from it; that reading is the detail.
	 */
	qrReplaced: "@qr_replaced",
} as const;
type CheckReason = (typeof CHECK_REASONS)[keyof typeof CHECK_REASONS];

export function checkReason(code: CheckReason, detail = ""): string {
	return detail === "" ? code : `${code}:${detail}`;
}

/** Splits a reason written by `checkReason`. Null for a sentence a model or a person wrote. */
export function parseCheckReason(reason: string): { code: CheckReason; detail: string } | null {
	if (!reason.startsWith("@")) return null;
	const cut = reason.indexOf(":");
	const code = cut === -1 ? reason : reason.slice(0, cut);
	const known = Object.values(CHECK_REASONS).find((value) => value === code);
	if (known === undefined) return null;
	return { code: known, detail: cut === -1 ? "" : reason.slice(cut + 1) };
}

const UPRIGHT_ROTATIONS = ["0", "90", "180", "270"] as const;

export const cardExtractionSchema = z.object({
	person: z.object({
		name: bilingualSchema.describe("The card holder's name in each script as printed."),
		reading: z
			.string()
			.describe("Printed pronunciation aid such as furigana or bopomofo. Empty if none."),
	}),
	identities: z
		.array(extractedIdentitySchema)
		.describe("One entry per organisation on the card. The main one comes first."),
	sharedContacts: z
		.array(extractedContactSchema)
		.describe(
			"Contact details that do not belong to one particular organisation on a card that lists several, or that are plainly personal.",
		),
	suggestedTags: z.array(extractedTagSchema),
	languages: z
		.array(z.string())
		.describe('BCP 47 tags of the languages printed on the card, e.g. "zh-Hant", "en", "ja".'),
	uprightRotation: z
		.enum(UPRIGHT_ROTATIONS)
		.describe("Degrees to rotate the first image clockwise so its text reads upright."),
	uncertain: z.array(uncertainFieldSchema),
	otherText: z
		.array(z.string())
		.describe(
			"Other printed text worth keeping verbatim: slogans, services, tax id, licence numbers.",
		),
});
export type CardExtraction = z.infer<typeof cardExtractionSchema>;

// Keep this server-generated evidence out of the provider's response schema and editable fields.
export const MAX_QR_TEXT_UNITS = 500;
export const READING_LISTS = [
	"identities",
	"titles",
	"contacts",
	"otherTexts",
	"languages",
	"uncertain",
] as const;
export const readingLimitSchema = z.object({
	field: z.enum([
		"name",
		"organization",
		"department",
		"title",
		"reading",
		"label",
		"value",
		"extension",
		"otherText",
		"reason",
		"draftBytes",
		...READING_LISTS,
	]),
	limit: z.number().int().positive(),
});
export type ReadingLimit = z.infer<typeof readingLimitSchema>;

const omittedQrCodeSchema = z.discriminatedUnion("reason", [
	z.object({
		codeId: z.string(),
		reason: z.literal("text_too_long"),
		limit: z.number().int().positive(),
	}),
	readingLimitSchema.extend({ codeId: z.string(), reason: z.literal("field_too_long") }),
]);
export type OmittedQrCode = z.infer<typeof omittedQrCodeSchema>;
export const omittedQrCodesSchema = z.array(omittedQrCodeSchema).optional();
export const storedExtractionSchema = cardExtractionSchema.extend({
	omittedQrCodes: omittedQrCodesSchema,
});

export type StoredExtraction = z.infer<typeof storedExtractionSchema>;

export function emptyExtraction(): CardExtraction {
	return {
		person: { name: { local: "", latin: "" }, reading: "" },
		identities: [],
		sharedContacts: [],
		suggestedTags: [],
		languages: [],
		uprightRotation: "0",
		uncertain: [],
		otherText: [],
	};
}

/**
 * The working copy the owner edits before confirming a card.
 *
 * It starts as a copy of the extraction (or empty when no AI provider is configured) and adds the
 * decisions only the owner can make: which existing records a block updates, which identity is
 * the main one, and which tags to keep.
 */
const draftTitleSchema = bilingualSchema;

/**
 * What to do when a card disagrees with a role that is already stored: the stored role has a
 * current title the card does not print, or a different department. Only the owner knows whether
 * the card is the newer or the older of the two, so the system never decides this itself.
 */
export const HISTORY_DECISIONS = ["card_is_newer", "card_is_older", "keep_all"] as const;
export type HistoryDecision = (typeof HISTORY_DECISIONS)[number];

const draftIdentitySchema = z.object({
	organization: bilingualSchema,
	organizationKind: z.enum(ORG_KINDS),
	department: bilingualSchema,
	titles: z.array(draftTitleSchema),
	contacts: z.array(extractedContactSchema),
	isPrimary: z.boolean(),
	/** Existing identity of the target person that this block updates. Null creates a new one. */
	identityId: z.string().nullable(),
	/** Existing organisation to attach to. Null matches by name or creates a new one. */
	organizationId: z.string().nullable(),
	/** The owner's answer when the card disagrees with the stored role. Null asks later. */
	historyDecision: z.enum(HISTORY_DECISIONS).nullable(),
});
export type DraftIdentity = z.infer<typeof draftIdentitySchema>;

export const cardDraftSchema = z.object({
	person: z.object({
		name: bilingualSchema,
		reading: z.string(),
		nickname: z.string(),
	}),
	identities: z.array(draftIdentitySchema),
	sharedContacts: z.array(extractedContactSchema),
	tags: z.array(extractedTagSchema),
	uncertain: z.array(uncertainFieldSchema),
	otherText: z.array(z.string()),
});
export type CardDraft = z.infer<typeof cardDraftSchema>;

export function emptyDraft(): CardDraft {
	return {
		person: { name: { local: "", latin: "" }, reading: "", nickname: "" },
		identities: [],
		sharedContacts: [],
		tags: [],
		uncertain: [],
		otherText: [],
	};
}

export function draftFromExtraction(extraction: CardExtraction): CardDraft {
	return {
		person: {
			name: { ...extraction.person.name },
			reading: extraction.person.reading,
			nickname: "",
		},
		identities: extraction.identities.map((identity, index) => ({
			organization: { ...identity.organization },
			organizationKind: identity.organizationKind,
			department: { ...identity.department },
			titles: identity.titles.map((title) => ({ ...title })),
			contacts: identity.contacts.map((contact) => ({ ...contact })),
			isPrimary: index === 0,
			identityId: null,
			organizationId: null,
			historyDecision: null,
		})),
		sharedContacts: extraction.sharedContacts.map((contact) => ({ ...contact })),
		tags: extraction.suggestedTags.map((tag) => ({ ...tag })),
		uncertain: extraction.uncertain.map((item) => ({ ...item })),
		otherText: [...extraction.otherText],
	};
}

type PathStep = string | number;

/** Splits `identities[0].titles[1].local` into `["identities", 0, "titles", 1, "local"]`. */
export function parseFieldPath(path: string): PathStep[] | null {
	const steps: PathStep[] = [];
	const pattern = /([A-Za-z][A-Za-z0-9]*)|\[(\d+)\]/g;
	let consumed = 0;
	for (const match of path.matchAll(pattern)) {
		const index = match.index;
		const gap = path.slice(consumed, index);
		if (gap !== "" && gap !== ".") return null;
		if (match[1] !== undefined) steps.push(match[1]);
		else if (match[2] !== undefined) steps.push(Number(match[2]));
		consumed = index + match[0].length;
	}
	if (consumed !== path.length || steps.length === 0) return null;
	return steps;
}

/**
 * Reads the string a field path points at, or `undefined` when the path does not lead to a string.
 * Works on extractions and drafts alike because they share field names.
 */
export function readFieldPath(root: CardExtraction | CardDraft, path: string): string | undefined {
	const steps = parseFieldPath(path);
	if (steps === null) return undefined;
	let current: unknown = root;
	for (const step of steps) {
		if (typeof step === "number") {
			if (!Array.isArray(current)) return undefined;
			current = current[step];
		} else {
			if (current === null || typeof current !== "object" || Array.isArray(current))
				return undefined;
			current = (current as Record<string, unknown>)[step];
		}
	}
	return typeof current === "string" ? current : undefined;
}

export function bilingualPaths(base: string, value: Bilingual): string[] {
	const paths: string[] = [];
	if (value.local !== "") paths.push(`${base}.local`);
	if (value.latin !== "") paths.push(`${base}.latin`);
	return paths;
}
