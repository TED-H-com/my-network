import { z } from "zod";
import { lookupId } from "./entity-id.ts";
import { extractedTagSchema, HISTORY_DECISIONS } from "./extraction.ts";
import { googleDeletedSchema, googleReplaceSchema } from "./google.ts";
import { personSummarySchema, reviewItemSchema } from "./model.ts";

const personIds = z.tuple([lookupId, lookupId]).optional();
// Reject a misplaced pair instead of silently stripping it as an unknown field.
const otherAnswer = z.object({
	personIds: z.never("personIds is only valid for a duplicate contact pair.").optional(),
});
const revision = z.string().optional();
const questionAnswer = otherAnswer.extend({ revision });

/**
 * The owner's answers to the questions in the review list. Each kind of question accepts its own
 * answers; `dismiss` ("leave it, do not ask again") is unavailable for Google questions.
 */
export const reviewAnswerSchema = z.discriminatedUnion("action", [
	otherAnswer.extend({
		action: z.literal("google_update"),
		decision: z.enum(["keep_mine", "take_google", "later"]),
		etag: z.string(),
		hash: z.string(),
	}),
	otherAnswer.extend({
		action: z.literal("google_conflict"),
		decision: z.enum(["send_mine", "keep_google", "take_google", "later"]),
		etag: z.string(),
		hash: z.string(),
	}),
	otherAnswer.extend({
		action: z.literal("google_replace"),
		decision: z.enum(["replace", "stop"]),
		...googleReplaceSchema.shape,
	}),
	otherAnswer.extend({
		action: z.literal("google_deleted"),
		decision: z.enum(["stop", "recreate"]),
		...googleDeletedSchema.shape,
	}),
	otherAnswer.extend({
		action: z.literal("google_merged"),
		decision: z.enum(["delete", "keep", "later"]),
		hash: z.string(),
	}),
	z.object({ action: z.literal("dismiss"), personIds, revision }),
	/** `field_uncertain`: the owner checked the values (and corrected the person if needed). */
	questionAnswer.extend({ action: z.literal("checked") }),
	/** `duplicate_person` (pair): they are one person; keep this record and fold the other in. */
	z.object({ action: z.literal("merge"), keepPersonId: z.string(), personIds }),
	/** `duplicate_person` (pair): they are different people. Never asked again. */
	z.object({ action: z.literal("different"), personIds }),
	/** `face_match`: the face is this person (one of the candidates or anyone else). */
	questionAnswer.extend({ action: z.literal("assign_face"), personId: z.string() }),
	/** `face_match`: the face is none of the people offered. */
	questionAnswer.extend({ action: z.literal("reject_face") }),
	/** `tag_suggestion`: keep these tags; the rest of the suggestion is dropped. */
	questionAnswer.extend({
		action: z.literal("accept_tags"),
		tags: z.array(extractedTagSchema).max(50),
	}),
	/** `title_history`: which of the card and the stored role is the newer one. */
	questionAnswer.extend({
		action: z.literal("title_history"),
		decision: z.enum(HISTORY_DECISIONS),
	}),
]);
export type ReviewAnswer = z.infer<typeof reviewAnswerSchema>;

export const reviewAnswerResultSchema = z.object({
	item: reviewItemSchema,
	/** Actual endpoints, even when the question or the answer named an earlier contact. */
	keptId: z.string().optional(),
	mergedId: z.string().optional(),
	/** The person the answer changed or produced, when there is one. */
	personId: z.string().nullable(),
});
export type ReviewAnswerResult = z.infer<typeof reviewAnswerResultSchema>;

/** A page of questions together with the records they mention, so the list can be drawn at once. */
export const reviewListSchema = z.object({
	items: z.array(reviewItemSchema),
	nextCursor: z.string().nullable(),
	people: z.record(z.string(), personSummarySchema),
	/** Square face crops by face id, for `face_match` questions. */
	faceCrops: z.record(z.string(), z.string()),
	/** Front-side thumbnail (or the photo itself) by card id. */
	cardThumbs: z.record(z.string(), z.string()),
	/** Open questions per kind, for the badges. */
	counts: z.record(z.string(), z.number().int()),
});
export type ReviewList = z.infer<typeof reviewListSchema>;
