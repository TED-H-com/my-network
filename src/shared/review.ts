import { z } from "zod";
import { bilingualSchema, isEmptyBilingual, matchKey } from "./bilingual.ts";
import { extractedTagSchema } from "./extraction.ts";
import {
	googleConflictSchema,
	googleDeletedSchema,
	googleMergedSchema,
	googleReplaceSchema,
} from "./google.ts";
import type { Identity } from "./model.ts";

/**
 * The questions the system puts to the owner instead of deciding by itself.
 *
 * Each kind has its own payload shape. A question is identified by its subject key, so asking the
 * same thing twice updates the open question instead of adding another one.
 */

/** Why two records look like the same person. */
const MATCH_REASONS = [
	"email",
	"mobile",
	"phone",
	"name",
	"name_and_organization",
	"face",
] as const;
export type MatchReason = (typeof MATCH_REASONS)[number];

export const personCandidateSchema = z.object({
	personId: z.string(),
	reasons: z.array(z.enum(MATCH_REASONS)),
	/** Best face similarity (cosine, 0–1) when a face was compared, else null. */
	faceSimilarity: z.number().nullable(),
	/** 0–1, for ordering only. It is never used to merge anything without the owner. */
	score: z.number(),
});
export type PersonCandidate = z.infer<typeof personCandidateSchema>;

/** Values the AI marked as not confidently readable on a card. */
const fieldUncertainPayloadSchema = z.object({
	fields: z.array(
		z.object({
			path: z.string(),
			reason: z.string(),
			/** The value as read, so the question still makes sense after the draft changes. */
			value: z.string(),
		}),
	),
});
export type FieldUncertainPayload = z.infer<typeof fieldUncertainPayloadSchema>;

/** A card that may belong to someone already stored, or two stored people who may be one. */
const duplicatePersonPayloadSchema = z.discriminatedUnion("scope", [
	z.object({
		scope: z.literal("card"),
		candidates: z.array(personCandidateSchema),
	}),
	z.object({
		scope: z.literal("pair"),
		deferred: z.boolean().optional(),
		personIds: z.tuple([z.string(), z.string()]),
		reasons: z.array(z.enum(MATCH_REASONS)),
		faceSimilarity: z.number().nullable(),
		/** Ordered endpoints at creation. Older backups predate this field. */
		originalPersonIds: z.tuple([z.string(), z.string()]).optional(),
	}),
]);
export type DuplicatePersonPayload = z.infer<typeof duplicatePersonPayloadSchema>;

/** A face that resembles people already stored. */
export const faceMatchPayloadSchema = z.object({
	faceId: z.string(),
	candidates: z.array(z.object({ personId: z.string(), similarity: z.number() })),
});
export type FaceMatchPayload = z.infer<typeof faceMatchPayloadSchema>;

const tagSuggestionPayloadSchema = z.object({
	tags: z.array(extractedTagSchema),
});
export type TagSuggestionPayload = z.infer<typeof tagSuggestionPayloadSchema>;

/** A card that disagrees with a role already stored for the person. */
const titleHistoryPayloadSchema = z.object({
	/** Ordered with change-log IDs, even when a refreshed question retains its ID. */
	revision: z.string().optional(),
	/** Private origins, independent of the role and title IDs remapped by merges. */
	blockIdentityId: z.string().optional(),
	otherCardId: z.string().optional(),
	identityId: z.string(),
	organization: bilingualSchema,
	/** Set when the card prints a different department from the stored one. */
	department: z.object({ stored: bilingualSchema, card: bilingualSchema }).nullable(),
	/** Stored current titles that the card does not print. */
	notOnCard: z.array(
		z.object({ id: z.string(), title: bilingualSchema, sourceId: z.string().optional() }),
	),
	/** Titles this card added. */
	added: z.array(z.object({ id: z.string(), title: bilingualSchema })),
	cardReceivedDate: z.string().nullable(),
	/** Latest received date among the person's other cards for this role, if any is dated. */
	otherCardsLatestDate: z.string().nullable(),
});
export type TitleHistoryPayload = z.infer<typeof titleHistoryPayloadSchema>;

const duplicateRoleSchema = z.object({ identityIds: z.tuple([z.string(), z.string()]) });

export const reviewPayloadSchemas = {
	google_update: googleConflictSchema,
	google_conflict: googleConflictSchema,
	google_replace: googleReplaceSchema,
	google_deleted: googleDeletedSchema,
	google_merged: googleMergedSchema,
	field_uncertain: fieldUncertainPayloadSchema,
	duplicate_person: duplicatePersonPayloadSchema,
	duplicate_role: duplicateRoleSchema,
	face_match: faceMatchPayloadSchema,
	tag_suggestion: tagSuggestionPayloadSchema,
	title_history: titleHistoryPayloadSchema,
} as const;

export interface ReviewPayloads {
	google_update: z.infer<typeof googleConflictSchema>;
	google_conflict: z.infer<typeof googleConflictSchema>;
	google_replace: z.infer<typeof googleReplaceSchema>;
	google_deleted: z.infer<typeof googleDeletedSchema>;
	google_merged: z.infer<typeof googleMergedSchema>;
	field_uncertain: FieldUncertainPayload;
	duplicate_person: DuplicatePersonPayload;
	duplicate_role: z.infer<typeof duplicateRoleSchema>;
	face_match: FaceMatchPayload;
	tag_suggestion: TagSuggestionPayload;
	title_history: TitleHistoryPayload;
}

/** Subject keys: one open question per subject. */
export const reviewSubject = {
	googleMerged: (mergedId: string) => `google_merged:${mergedId}`,
	googleReplace: (personId: string) => `google_replace:${personId}`,
	googleDeleted: (personId: string) => `google_deleted:${personId}`,
	googleUpdate: (personId: string) => `google_update:${personId}`,
	googleConflict: (personId: string) => `google_conflict:${personId}`,
	fieldUncertain: (cardId: string) => `field_uncertain:${cardId}`,
	duplicateRole: (a: string, b: string) => `duplicate_role:${[a, b].sort().join(":")}`,
	duplicateCard: (cardId: string) => `duplicate_person:card:${cardId}`,
	duplicatePair: (a: string, b: string) =>
		a < b ? `duplicate_person:pair:${a}:${b}` : `duplicate_person:pair:${b}:${a}`,
	faceMatch: (faceId: string) => `face_match:${faceId}`,
	tagSuggestion: (personId: string) => `tag_suggestion:${personId}`,
	titleHistory: (cardId: string, identityId: string) => `title_history:${cardId}:${identityId}`,
} as const;

// Both previews and the transaction use the same evidence, independent of display order.
type MergeRole = Pick<
	Identity,
	"id" | "department" | "startDate" | "endDate" | "isCurrent" | "titles" | "note"
> & {
	organization: { id: string } | null;
};

function compatibleRoles(a: MergeRole, b: MergeRole) {
	if (a.isCurrent !== b.isCurrent) return false;
	for (const field of ["startDate", "endDate", "note"] as const)
		if (a[field] && b[field] && a[field] !== b[field]) return false;
	if (!isEmptyBilingual(a.department) && !isEmptyBilingual(b.department)) {
		let matched = false;
		for (const script of ["local", "latin"] as const) {
			const left = matchKey(a.department[script]);
			const right = matchKey(b.department[script]);
			if (!left || !right) continue;
			if (left !== right) return false;
			matched = true;
		}
		if (!matched) return false;
	}
	// An extra title can move intact. Never collapse two versions of a title
	// that differ in translation or in whether the title is still current.
	const contains = (x: MergeRole, y: MergeRole) =>
		y.titles.every((t) =>
			x.titles.some(
				(u) =>
					t.isCurrent === u.isCurrent &&
					matchKey(t.title.local) === matchKey(u.title.local) &&
					matchKey(t.title.latin) === matchKey(u.title.latin),
			),
		);
	return contains(a, b) || contains(b, a);
}

export function planRoleMoves(kept: MergeRole[], incoming: MergeRole[]) {
	return incoming.map((role) => {
		const org = role.organization?.id;
		const peers = org ? kept.filter((other) => other.organization?.id === org) : [];
		const matches = peers.filter((other) => compatibleRoles(role, other));
		const [peer] = matches;
		const combine =
			peer &&
			matches.length === 1 &&
			!incoming.some(
				(other) =>
					other.id !== role.id && other.organization?.id === org && compatibleRoles(other, peer),
			);
		return {
			id: role.id,
			combineWith: combine ? peer.id : null,
			askAbout: combine ? [] : peers.map((other) => other.id),
		};
	});
}
