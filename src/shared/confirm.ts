import { z } from "zod";
import { bilingualSchema } from "./bilingual.ts";
import { personEditSchema, tagInputName } from "./edit.ts";
import { cardDraftSchema, extractedTagSchema } from "./extraction.ts";
import { isIsoDate } from "./ids.ts";

/**
 * Turning a reviewed card into contact data.
 *
 * The owner chooses who the card belongs to (a new person or one already stored). The card is
 * then merged into that person by adding: new roles, new titles and new contact details are
 * appended, and empty fields are filled. Nothing that is already stored is replaced or removed
 * unless the owner said which of the two is newer.
 */

const dateOrNull = z.string().refine(isIsoDate, "must be a date written as YYYY-MM-DD").nullable();

/** How the owner came by a card. Stored on the card, so each card keeps its own story. */
export const relationshipSchema = z.object({
	receivedDate: dateOrNull,
	/** Where or how the owner met the person. */
	occasion: z.string().max(500),
	introducerText: z.string().max(200),
	/** The introducer, when that person is stored too. */
	introducerPersonId: z.string().nullable(),
	note: z.string().max(4000),
});
export type Relationship = z.infer<typeof relationshipSchema>;

export function emptyRelationship(): Relationship {
	return {
		receivedDate: null,
		occasion: "",
		introducerText: "",
		introducerPersonId: null,
		note: "",
	};
}

// Unfinished draft fields can be read and corrected before matching.
const reviewedDraft = cardDraftSchema.extend({
	tags: z.array(extractedTagSchema.extend({ name: tagInputName })),
});

/** Opaque version of the saved card, independent of edits proposed in a preview. */
export const cardBaseSchema = z.string().regex(/^[a-f0-9]{64}$/);

export const confirmRequestSchema = z
	.object({
		cardBase: cardBaseSchema.optional(),
		draft: reviewedDraft,
		/** The person this card belongs to. Null creates a new person. */
		personId: z.string().nullable(),
		/** `updatedAt` of that person when the preview was made; a stale value refuses the confirm. */
		baseUpdatedAt: z.string().nullable(),
		/** True when this is one of the owner's own cards. */
		isSelf: z.boolean(),
		relationship: relationshipSchema,
		/** Faces found in this card's photos that the owner says are this person. */
		faceIds: z.array(z.string()).max(50),
	})
	.refine(({ personId, baseUpdatedAt }) => personId === null || baseUpdatedAt !== null, {
		path: ["baseUpdatedAt"],
		message: "An existing person requires the timestamp from the preview",
	});
export type ConfirmRequest = z.infer<typeof confirmRequestSchema>;

export const previewRequestSchema = z.object({
	cardBase: cardBaseSchema.optional(),
	draft: reviewedDraft,
	personId: z.string().nullable(),
	isSelf: z.boolean(),
	/**
	 * When true, draft roles that name an organisation the person already has a role in are linked
	 * to that role, and the linked draft is returned. Used once, when the owner picks the person.
	 */
	autoLink: z.boolean(),
});
export type PreviewRequest = z.infer<typeof previewRequestSchema>;

const CONFIRM_CHANGE_KINDS = [
	"person_created",
	"name_filled",
	"name_differs",
	"reading_filled",
	"identity_added",
	"identity_matched",
	"organization_name_filled",
	"department_filled",
	"department_differs",
	"department_replaced",
	"title_added",
	"title_added_as_past",
	"title_filled",
	"title_marked_past",
	"title_not_on_card",
	"contact_added",
	"contact_filled",
	"tag_added",
] as const;
export type ConfirmChangeKind = (typeof CONFIRM_CHANGE_KINDS)[number];

/** One thing confirming will do, or one difference it will leave for the owner to settle. */
const confirmChangeSchema = z.object({
	kind: z.enum(CONFIRM_CHANGE_KINDS),
	/** Index of the draft role the change comes from; null for the person or shared contacts. */
	identityIndex: z.number().int().nullable(),
	/** The value from the card. */
	value: z.string(),
	/** The stored value it meets, when there is one. */
	stored: z.string(),
});
export type ConfirmChange = z.infer<typeof confirmChangeSchema>;

/** A disagreement between the card and a stored role that only the owner can settle. */
const historyQuestionSchema = z.object({
	identityIndex: z.number().int(),
	identityId: z.string(),
	organization: bilingualSchema,
	department: z.object({ stored: bilingualSchema, card: bilingualSchema }).nullable(),
	notOnCard: z.array(bilingualSchema),
	added: z.array(bilingualSchema),
});

export const confirmPreviewSchema = z.object({
	cardBase: cardBaseSchema,
	/** The draft, with role links filled in when `autoLink` was requested. */
	draft: cardDraftSchema,
	personId: z.string().nullable(),
	baseUpdatedAt: z.string().nullable(),
	/** The person as it will be saved. */
	edit: personEditSchema,
	changes: z.array(confirmChangeSchema),
	/** Unanswered questions. Confirming with these open adds them to the review list. */
	questions: z.array(historyQuestionSchema),
});
export type ConfirmPreview = z.infer<typeof confirmPreviewSchema>;

export const confirmResultSchema = z.object({
	cardId: z.string(),
	personId: z.string(),
	created: z.boolean(),
	identityIds: z.array(z.string()),
	/** Review items opened by this confirmation. */
	reviewItemIds: z.array(z.string()),
});
export type ConfirmResult = z.infer<typeof confirmResultSchema>;
