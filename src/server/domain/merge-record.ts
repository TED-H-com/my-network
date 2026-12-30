import type { GOOGLE_REVIEW_KINDS } from "../../shared/vocab.ts";
import type {
	ContactPointTable,
	GoogleLinkTable,
	IdentityTable,
	IdentityTitleTable,
	OrganizationTable,
	PersonTable,
} from "../db/schema.ts";
import type { ReviewChange } from "./review.ts";

export type PersonFields = Pick<
	PersonTable,
	| "name_local"
	| "name_latin"
	| "family_local"
	| "given_local"
	| "family_latin"
	| "given_latin"
	| "name_reading"
	| "nickname"
	| "note"
	| "last_contacted_date"
	| "next_followup_date"
	| "next_followup_note"
	| "is_self"
	| "avatar_face_id"
>;
export type IdentityFields = Pick<
	IdentityTable,
	"department_local" | "department_latin" | "start_date" | "end_date" | "note"
>;
export type OrganizationFields = Pick<
	OrganizationTable,
	"name_local" | "name_latin" | "website" | "note"
>;

export interface FieldChange<T> {
	before: Partial<T>;
	after: Partial<T>;
}

export interface DismissedGoogleReview {
	id: string;
	kind: (typeof GOOGLE_REVIEW_KINDS)[number];
	deferred: boolean;
	fingerprint: string | null;
}

export interface RoleChildren {
	titleIds: string[];
	contactIds: string[];
	cardIds: string[];
}

export type TitleFields = Pick<IdentityTitleTable, "title_local" | "title_latin" | "is_current">;
export type ContactFields = Pick<
	ContactPointTable,
	"kind" | "label" | "value" | "value_latin" | "extension" | "is_primary" | "status"
>;

export interface OriginalDetails {
	/** Rendered employer names can change independently of the roles. */
	roles?: Array<{
		id: string;
		name_local: string;
		name_latin: string;
		department_local?: string;
		department_latin?: string;
	}>;
	titles: Array<{ id: string; fields: TitleFields }>;
	contacts: Array<{ id: string; fields: ContactFields; normalized: string }>;
}

export interface NoteSequence {
	/** Only merges extending the exact same note share a sequence. */
	groupId: string;
	base: string;
	version: string;
}

export interface PersonMergeRecord {
	/** Every tag and face rejection copied by this merge was marked. */
	copyMarkers?: true;
	reviewChanges?: ReviewChange[];
	roleReviewIds?: string[];
	clearedIntroductions?: Array<{ cardId: string; introducerId: string }>;
	noteSequence?: NoteSequence;
	/** Retained if erasure has removed the surrounding combined note. */
	noteContribution?: string;
	fieldsErased?: true;
	/** The editor and card confirmation can fill existing rows without changing their ids. */
	originals?: OriginalDetails;
	googleLinkBeforeMerge?: GoogleLinkTable;
	googleLinkAccount?: string | null;
	googleLinkGeneration?: number;
	dismissedGoogleReviews?: DismissedGoogleReview[];
	inheritedGoogleLink?: boolean;
	inheritedStoppedGoogleLink?: boolean;
	version: 1;
	keptId: string;
	mergedId: string;
	mergedStatus: "active" | "archived";
	/** The original choice is kept here while the face belongs to the kept person. */
	mergedAvatarFaceId?: string;
	fields: FieldChange<PersonFields>;
	identityFields: Array<{ id: string; sourceId?: string } & FieldChange<IdentityFields>>;
	/** Whole roles that changed owner. */
	identities: Array<{
		id: string;
		wasPrimary: boolean;
		sortOrder: number;
		/** Older records only identified the role itself. */
		children?: RoleChildren;
	}>;
	/** Titles moved into a role the kept record already had. */
	titles: Array<{ id: string; fromIdentityId: string; sortOrder: number }>;
	/** Contact details moved on their own (personal ones, or into a role that already existed). */
	contacts: Array<{ id: string; fromIdentityId: string | null; sortOrder: number }>;
	cardLinks: Array<{
		cardId: string;
		fromIdentityId: string;
		toIdentityId: string;
		added: boolean;
	}>;
	cardIds: string[];
	photoIds: string[];
	faceIds: string[];
	rejectedFaceIds: string[];
	reviewItemIds: string[];
	tagIds: string[];
}

interface OrganizationAssignment {
	id: string;
	person_id: string;
	created_at: string;
	reassignments: number;
}

export interface OrganizationMergeRecord {
	version: 1;
	keptId: string;
	mergedId: string;
	fields: FieldChange<OrganizationFields>;
	identityIds: string[];
	assignments?: OrganizationAssignment[];
}
