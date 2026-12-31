import type { Kysely, Transaction } from "kysely";
import type {
	AiProvider,
	AiPurpose,
	CardSide,
	CardStatus,
	ContactKind,
	DraftSource,
	ExtractionStatus,
	OrgKind,
	PersonStatus,
	ProcessStatus,
	ReviewKind,
	ReviewStatus,
	TagCategory,
} from "../../shared/vocab.ts";

/**
 * Table shapes for both backends (SQLite and Postgres).
 *
 * Portable column rules, so one set of queries runs on both:
 * - ids are UUIDv7 text; foreign keys are text.
 * - timestamps are ISO-8601 UTC text (`2026-12-26T09:00:00.000Z`); dates are `YYYY-MM-DD` text.
 * - booleans are integers 0 / 1.
 * - structured values are JSON text in `*_json` columns.
 * - free text is never null: an absent value is the empty string. Null means "no reference" or
 *   "no date".
 */

export type Flag = 0 | 1;

export interface BlobTable {
	sha256: string;
	size: number;
	mime: string;
	width: number | null;
	height: number | null;
	created_at: string;
}

export interface PersonTable {
	/** Set only on creation, retained until this row is deleted. */
	client_key: string | null;
	/** SHA-256 of the parsed creation edit for this key. */
	client_key_hash: string | null;
	id: string;
	name_local: string;
	name_latin: string;
	family_local: string;
	given_local: string;
	family_latin: string;
	given_latin: string;
	/** `matchKey` of each side of the name, for finding the same person on another card. */
	name_key_local: string;
	name_key_latin: string;
	name_reading: string;
	nickname: string;
	/** 1 for the owner's own profile, whose identities are "my cards". */
	is_self: Flag;
	note: string;
	last_contacted_date: string | null;
	next_followup_date: string | null;
	next_followup_note: string;
	/** Face shown as the avatar. Null picks the best confirmed face automatically. */
	avatar_face_id: string | null;
	status: PersonStatus;
	merged_into: string | null;
	/** Lower-cased, width-folded text of everything searchable about the person. */
	search_text: string;
	created_at: string;
	updated_at: string;
}

export interface OrganizationTable {
	id: string;
	name_local: string;
	name_latin: string;
	/** `organizationKey` of each side of the name: folded and without the legal-form suffix. */
	name_key_local: string;
	name_key_latin: string;
	kind: OrgKind;
	website: string;
	note: string;
	status: "active" | "merged";
	merged_into: string | null;
	search_text: string;
	created_at: string;
	updated_at: string;
}

/** One role of one person: at most one organisation, with its own titles and contact details. */
export interface IdentityTable {
	id: string;
	person_id: string;
	organization_id: string | null;
	department_local: string;
	department_latin: string;
	is_primary: Flag;
	/** 0 once the person has left the role. Past identities are kept, never deleted. */
	is_current: Flag;
	start_date: string | null;
	end_date: string | null;
	note: string;
	sort_order: number;
	/** The card whose confirmation created this role, if one did. */
	source_card_id: string | null;
	created_at: string;
	updated_at: string;
}

export interface IdentityTitleTable {
	id: string;
	identity_id: string;
	title_local: string;
	title_latin: string;
	is_current: Flag;
	sort_order: number;
	source_card_id: string | null;
	created_at: string;
	updated_at: string;
}

export interface ContactPointTable {
	id: string;
	person_id: string;
	/** Null for personal contact details that belong to no single role. */
	identity_id: string | null;
	kind: ContactKind;
	label: string;
	/** Verbatim as printed or typed. An address is stored whole and is never split or rewritten. */
	value: string;
	/** Latin-script form of an address when the card prints one. */
	value_latin: string;
	/** Comparison form: E.164 phone, lower-cased email, host + path of a URL. Empty if none. */
	normalized: string;
	extension: string;
	is_primary: Flag;
	status: "active" | "retired";
	source_card_id: string | null;
	sort_order: number;
	created_at: string;
	updated_at: string;
}

export interface CardTable {
	id: string;
	person_id: string | null;
	status: CardStatus;
	received_date: string | null;
	occasion: string;
	introducer_text: string;
	introducer_person_id: string | null;
	note: string;
	/** Where the background pipeline (crop, QR, faces, reading) stands for this card. */
	process_status: ProcessStatus;
	process_error: string;
	extraction_status: ExtractionStatus;
	extraction_provider: AiProvider | "";
	extraction_model: string;
	extraction_error: string;
	/** What the AI returned, after validation. Never edited afterwards. */
	extraction_json: string | null;
	/** The owner's working copy until the card is confirmed, then the confirmed content. */
	draft_json: string | null;
	search_text: string;
	/** Original supplied fields. Editing, confirming and reading leave this reset point intact. */
	import_draft_json: string | null;
	/** Approved provider and endpoint, including for later picture changes. */
	import_destination_json: string | null;
	/** One pending replacement. Saving or resetting revokes it, even on a return to identical text. */
	replace_draft_hash: string | null;
	/**
	 * Where the draft came from. A draft the owner has saved is never replaced by a later
	 * automatic reading.
	 */
	draft_source: DraftSource;
	/**
	 * Counts changes to the card's pictures (a side added or retaken, a crop set by hand).
	 * Background work is queued for one revision and discards its result when the pictures have
	 * changed since.
	 */
	image_rev: number;
	/** Chosen by the uploading client, so that sending the same capture twice makes one card. */
	client_key: string | null;
	created_at: string;

	updated_at: string;
	confirmed_at: string | null;
}

export interface CardResearchTable {
	id: string;
	card_id: string;
	/** Retain the subject for erasure even after a card is detached. */
	person_id: string;
	version: number;
	status: "done" | "empty" | "failed";
	reason: string | null;
	provider: "anthropic" | "openai";
	model: string;
	query_json: string;
	findings_json: string;
	created_at: string;
	accepted_json: string | null;
}

export interface CardImageTable {
	id: string;
	card_id: string;
	side: CardSide;
	original_sha: string;
	cropped_sha: string | null;
	thumb_sha: string | null;
	crop_quad_json: string | null;
	/** How the crop was found: contour, flood, min-area-rect, full-frame or manual. */
	crop_method: string;
	/** Quarter turns clockwise applied after the crop: 0, 90, 180 or 270. */
	rotation: number;
	original_width: number;
	original_height: number;
	/**
	 * Face models that last looked at this picture for a printed portrait. Empty: none has yet,
	 * for instance because the model files were installed later.
	 */
	faces_model: string;
	created_at: string;
	updated_at: string;
}

export interface CardIdentityTable {
	card_id: string;
	identity_id: string;
}

export interface QrPayloadTable {
	id: string;
	card_image_id: string;
	format: string;
	text: string;
	kind: string;
	created_at: string;
}

export interface PersonPhotoTable {
	id: string;
	person_id: string | null;
	/** The card whose capture produced this photo, if any. */
	card_id: string | null;
	original_sha: string;
	thumb_sha: string;
	width: number;
	height: number;
	/** Face models that last looked at this photo. Empty: none has yet. */
	faces_model: string;
	created_at: string;
}

export interface FaceTable {
	id: string;
	person_photo_id: string | null;
	card_image_id: string | null;
	box_json: string;
	landmarks_json: string;
	score: number;
	/** 128 little-endian float32 values (SFace), L2-normalised. */
	embedding: Uint8Array;
	model: string;
	crop_sha: string | null;
	/** Set only after the owner confirms whose face this is. */
	person_id: string | null;
	assigned_at: string | null;
	created_at: string;
}

/** "This face is not that person" decisions, so the same suggestion is not offered twice. */
export interface FaceRejectionTable {
	face_id: string;
	person_id: string;
	created_at: string;
}

export interface TagTable {
	id: string;
	name: string;
	/** `matchKey(name)`, plus a newline and id for pre-existing collisions within a category. */
	name_key: string;
	category: TagCategory;
	created_at: string;
}

export interface PersonTagTable {
	person_id: string;
	tag_id: string;
	source: "user" | "ai";
	created_at: string;
}

export interface ReviewItemTable {
	id: string;
	kind: ReviewKind;
	status: ReviewStatus;
	card_id: string | null;
	person_id: string | null;
	/** Identifies the question so the same one is never queued twice. */
	subject_key: string;
	payload_json: string;
	resolution_json: string | null;
	created_at: string;
	resolved_at: string | null;
}

export interface ChangeLogTable {
	id: string;
	/** Rows written by one user action share a group id. */
	group_id: string;
	entity_type: string;
	entity_id: string;
	action: string;
	before_json: string | null;
	after_json: string | null;
	actor: string;
	created_at: string;
}

export interface JobTable {
	id: string;
	kind: string;
	payload_json: string;
	status: "queued" | "running" | "done" | "failed";
	attempts: number;
	max_attempts: number;
	run_after: string;
	locked_by: string | null;
	locked_until: string | null;
	last_error: string;
	result_json: string | null;
	/** Optional key: only one queued or running job may hold a given key. */
	dedupe_key: string | null;
	/** A running attempt that must finish before this job can start. */
	after_job_id: string | null;
	created_at: string;
	updated_at: string;
	finished_at: string | null;
}

export interface SettingTable {
	key: string;
	value_json: string;
	updated_at: string;
}

export interface SessionTable {
	/** SHA-256 of the session token; the token itself is only ever in the cookie. */
	id_hash: string;
	created_at: string;
	expires_at: string;
	last_seen_at: string;
	user_agent: string;
}

/**
 * Installation secrets include the passphrase hash, setup code and device signing key.
 * Kept apart from `setting` so backups never carry them.
 */
export interface AuthSecretTable {
	key: string;
	value_json: string;
	updated_at: string;
}

export interface ApiTokenTable {
	id: string;
	name: string;
	token_hash: string;
	/** First characters of the token, shown so the owner can tell tokens apart. */
	token_prefix: string;
	scope: "read" | "write";
	created_at: string;
	last_used_at: string | null;
	revoked_at: string | null;
}

export interface AiUsageTable {
	id: string;
	at: string;
	month: string;
	provider: AiProvider;
	model: string;
	purpose: AiPurpose;
	input_tokens: number;
	output_tokens: number;
	outcome: "pending" | "ok" | "error";
	error_code: string;
}

export interface GoogleLinkTable {
	person_id: string;
	resource_name: string;
	etag: string;
	baseline_json: string;
	deleted_in_google: Flag;
	keep_after_merge: Flag;
	last_synced_at: string;
	last_error: string;
}

export interface Database {
	reading_compare: {
		job_id: string;
		card_id: string;
		person_id: string | null;
		confirmed_at: string | null;
		image_rev: number;
		destination_json: string;
		reading_json: string | null;
		failure: string | null;
	};
	google_link: GoogleLinkTable;
	google_import: {
		job_id: string;
		position: number;
		created_at: string;
		email: string;
		resource_name: string;
		etag: string;
		contact_json: string;
		summary_json: string;
		saved_json: string | null;
	};
	ai_usage: AiUsageTable;
	blob: BlobTable;
	person: PersonTable;
	organization: OrganizationTable;
	identity: IdentityTable;
	identity_title: IdentityTitleTable;
	contact_point: ContactPointTable;
	capture_key: { client_key: string; created_at: string };
	card: CardTable;
	card_research: CardResearchTable;
	card_image: CardImageTable;
	card_identity: CardIdentityTable;
	qr_payload: QrPayloadTable;
	person_photo: PersonPhotoTable;
	face: FaceTable;
	face_rejection: FaceRejectionTable & { copied_by_merge: string | null };
	tag: TagTable;
	person_tag: PersonTagTable & { copied_by_merge: string | null };
	review_item: ReviewItemTable;
	change_log: ChangeLogTable;
	job: JobTable;
	setting: SettingTable;
	session: SessionTable;
	auth_secret: AuthSecretTable;
	api_token: ApiTokenTable;
}

export type Db = Kysely<Database>;
export type Tx = Transaction<Database>;
/** Anything a repository can run queries on: the database itself or an open transaction. */
export type Queryable = Db | Tx;

export type SqlDialect = "sqlite" | "postgres";
