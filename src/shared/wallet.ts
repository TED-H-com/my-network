import { z } from "zod";
import { IMPORT_ORGANIZATION_LIMIT, importPreviewSchema } from "./api.ts";
import { entityId } from "./entity-id.ts";
import { cardDraftSchema } from "./extraction.ts";
import { quadSchema } from "./geometry.ts";

const position = z.int().positive();
const organizationIds = z.array(entityId.nullable()).max(IMPORT_ORGANIZATION_LIMIT).optional();
export const decisionSchema = z.discriminatedUnion("action", [
	z.strictObject({ position, action: z.literal("skip") }),
	z.strictObject({ position, action: z.literal("draft") }),
	z.strictObject({ position, action: z.literal("new"), organizationIds }),
	z.strictObject({ position, action: z.literal("merge"), personId: entityId, organizationIds }),
]);
export type WalletDecision = z.infer<typeof decisionSchema>;

const count = z.int().nonnegative();
const named = z.object({ name: z.string(), count });
const date = z.string().nullable();
export const walletRowSchema = z.object({
	position,
	draft: cardDraftSchema,
	note: z.string(),
	tagNames: z.array(z.string()),
	identity: z.string(),
	content: z.string(),
	createdAt: date,
	creationDate: date,
	receivedDate: date,
	pictures: z.object({
		front: z.boolean(),
		corners: quadSchema.nullable(),
		suppliedCrop: z.boolean(),
		croppedOnly: z.boolean(),
		orientationIgnored: z.boolean(),
		invalidCorners: z.boolean(),
	}),
	warnings: z.array(
		z.object({
			reason: z.enum([
				"wallet_date",
				"wallet_orientation",
				"wallet_cropped_only",
				"wallet_long_note",
			]),
			actual: count.optional(),
			limit: count.optional(),
		}),
	),
	reason: z
		.enum(["wallet_field_limit", "wallet_tag_name", "wallet_corners", "wallet_empty_contact"])
		.nullable(),
	problems: z.array(
		z.discriminatedUnion("reason", [
			z.object({
				reason: z.literal("wallet_field_limit"),
				field: z.string(),
				actual: count,
				limit: count,
			}),
			z.object({ reason: z.literal("wallet_tag_name"), field: z.string(), name: z.string() }),
		]),
	),
	uncertain: cardDraftSchema.shape.uncertain,
	notImported: z.array(z.string()),
	longNote: z.boolean(),
	skip: z.boolean(),
	canImport: z.boolean(),
	hasSubstance: z.boolean(),
	contactOnly: z.boolean(),
	suggested: z.enum(["draft", "new", "undecided"]).nullable(),
	status: z.enum(["new", "alreadyHere", "deleted"]),
	cardId: z.string().nullable(),
	contentMatch: z.enum(["same", "different", "unknown"]).nullable(),
	candidates: importPreviewSchema.shape.contacts.element.shape.candidates,
	duplicatePosition: position.nullable(),
});
export type WalletRow = z.infer<typeof walletRowSchema>;

export const walletPageSchema = z.object({
	summary: z.object({
		total: count,
		contactOnly: count,
		croppedOnly: count,
		enhanced: count,
		emailDrafts: count,
		longNotes: count,
		blocked: count,
		new: count,
		alreadyHere: count,
		deleted: count,
		undecided: count,
	}),
	rows: z.array(walletRowSchema),
	nextCursor: z.string().nullable(),
});
export type WalletPage = z.infer<typeof walletPageSchema>;

export const walletPreviewSchema = walletPageSchema.extend({
	token: z.string(),
	digest: z.string(),
	categories: z.array(named.extend({ selected: z.boolean() })),
	notImported: z.array(named),
	ignored: z.array(z.string()),
	ignoredCount: count,
	requiresNoteChoice: z.boolean(),
	useCreationDate: z.boolean(),
	longNotes: z.enum(["omitBackground", "skip"]).nullable(),
});
export type WalletPreview = z.infer<typeof walletPreviewSchema>;

export const WALLET_EXAMPLES = 200;
const failure = z.object({
	position,
	step: z.enum(["unsaved", "draft", "confirmed"]),
	reason: z.string(),
	message: z.string(),
	cardId: entityId.optional(),
});
export type WalletFailure = z.infer<typeof failure>;

export const walletStatusSchema = z.object({
	run: count,
	unsaved: count,
	failureOffset: count,
	nextFailureCursor: z.string().nullable(),
	state: z.enum(["idle", "running", "cancelling", "done", "cancelled"]),
	total: count,
	processed: count,
	counts: z.object({
		cardsWithContact: count,
		cardsWaiting: count,
		contactsCreated: count,
		contactsMerged: count,
		skipped: z.object({
			decision: count,
			already_here: count,
			deleted: count,
			blocked: count,
			long_note: count,
		}),
		undecided: count,
		failed: count,
	}),
	waiting: z.array(z.object({ position, cardId: z.string() })),
	undecided: z.array(z.object({ position })),
	failed: z.array(failure).max(WALLET_EXAMPLES),
});
export type WalletStatus = z.infer<typeof walletStatusSchema>;
