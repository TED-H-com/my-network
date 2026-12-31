import { type Kysely, sql } from "kysely";
import type { Migration } from "kysely/migration";
import type { SqlDialect } from "./schema.ts";

/**
 * Schema migrations, kept in code so the same list runs from source, from the compiled build and
 * inside tests without scanning the filesystem. Names sort in the order they must run.
 *
 * A migration that has shipped in a release is never edited; changes go into a new one.
 */
export function buildMigrations(dialect: SqlDialect): Record<string, Migration> {
	const binary = dialect === "postgres" ? "bytea" : "blob";
	const nameParts = ["family_local", "given_local", "family_latin", "given_latin"];

	return {
		"0001_initial": {
			// biome-ignore lint/suspicious/noExplicitAny: a migration runs against the schema as it was at that point, not today's types
			async up(db: Kysely<any>): Promise<void> {
				const s = db.schema;

				await s
					.createTable("blob")
					.addColumn("sha256", "text", (c) => c.primaryKey())
					.addColumn("size", "integer", (c) => c.notNull())
					.addColumn("mime", "text", (c) => c.notNull())
					.addColumn("width", "integer")
					.addColumn("height", "integer")
					.addColumn("created_at", "text", (c) => c.notNull())
					.execute();

				await s
					.createTable("person")
					.addColumn("id", "text", (c) => c.primaryKey())
					.addColumn("name_local", "text", (c) => c.notNull().defaultTo(""))
					.addColumn("name_latin", "text", (c) => c.notNull().defaultTo(""))
					.addColumn("name_key_local", "text", (c) => c.notNull().defaultTo(""))
					.addColumn("name_key_latin", "text", (c) => c.notNull().defaultTo(""))
					.addColumn("name_reading", "text", (c) => c.notNull().defaultTo(""))
					.addColumn("nickname", "text", (c) => c.notNull().defaultTo(""))
					.addColumn("is_self", "integer", (c) => c.notNull().defaultTo(0))
					.addColumn("note", "text", (c) => c.notNull().defaultTo(""))
					.addColumn("last_contacted_date", "text")
					.addColumn("next_followup_date", "text")
					.addColumn("next_followup_note", "text", (c) => c.notNull().defaultTo(""))
					.addColumn("avatar_face_id", "text")
					.addColumn("status", "text", (c) => c.notNull().defaultTo("active"))
					.addColumn("merged_into", "text")
					.addColumn("search_text", "text", (c) => c.notNull().defaultTo(""))
					.addColumn("created_at", "text", (c) => c.notNull())
					.addColumn("updated_at", "text", (c) => c.notNull())
					.execute();
				await s.createIndex("person_status_idx").on("person").columns(["status", "id"]).execute();
				await s.createIndex("person_key_local_idx").on("person").column("name_key_local").execute();
				await s.createIndex("person_key_latin_idx").on("person").column("name_key_latin").execute();
				await s
					.createIndex("person_followup_idx")
					.on("person")
					.column("next_followup_date")
					.execute();

				await s
					.createTable("organization")
					.addColumn("id", "text", (c) => c.primaryKey())
					.addColumn("name_local", "text", (c) => c.notNull().defaultTo(""))
					.addColumn("name_latin", "text", (c) => c.notNull().defaultTo(""))
					.addColumn("name_key_local", "text", (c) => c.notNull().defaultTo(""))
					.addColumn("name_key_latin", "text", (c) => c.notNull().defaultTo(""))
					.addColumn("kind", "text", (c) => c.notNull().defaultTo("other"))
					.addColumn("website", "text", (c) => c.notNull().defaultTo(""))
					.addColumn("note", "text", (c) => c.notNull().defaultTo(""))
					.addColumn("status", "text", (c) => c.notNull().defaultTo("active"))
					.addColumn("merged_into", "text")
					.addColumn("search_text", "text", (c) => c.notNull().defaultTo(""))
					.addColumn("created_at", "text", (c) => c.notNull())
					.addColumn("updated_at", "text", (c) => c.notNull())
					.execute();

				await s
					.createIndex("organization_key_local_idx")
					.on("organization")
					.column("name_key_local")
					.execute();
				await s
					.createIndex("organization_key_latin_idx")
					.on("organization")
					.column("name_key_latin")
					.execute();

				await s
					.createTable("card")
					.addColumn("id", "text", (c) => c.primaryKey())
					.addColumn("person_id", "text", (c) => c.references("person.id"))
					.addColumn("status", "text", (c) => c.notNull().defaultTo("draft"))
					.addColumn("received_date", "text")
					.addColumn("occasion", "text", (c) => c.notNull().defaultTo(""))
					.addColumn("introducer_text", "text", (c) => c.notNull().defaultTo(""))
					.addColumn("introducer_person_id", "text", (c) => c.references("person.id"))
					.addColumn("note", "text", (c) => c.notNull().defaultTo(""))
					.addColumn("process_status", "text", (c) => c.notNull().defaultTo("queued"))
					.addColumn("process_error", "text", (c) => c.notNull().defaultTo(""))
					.addColumn("extraction_status", "text", (c) => c.notNull().defaultTo("pending"))
					.addColumn("extraction_provider", "text", (c) => c.notNull().defaultTo(""))
					.addColumn("extraction_model", "text", (c) => c.notNull().defaultTo(""))
					.addColumn("extraction_error", "text", (c) => c.notNull().defaultTo(""))
					.addColumn("extraction_json", "text")
					.addColumn("draft_json", "text")
					.addColumn("draft_source", "text", (c) => c.notNull().defaultTo("none"))
					.addColumn("image_rev", "integer", (c) => c.notNull().defaultTo(0))
					.addColumn("client_key", "text")
					.addColumn("created_at", "text", (c) => c.notNull())
					.addColumn("updated_at", "text", (c) => c.notNull())
					.addColumn("confirmed_at", "text")
					.execute();
				await s.createIndex("card_person_idx").on("card").column("person_id").execute();
				await s.createIndex("card_status_idx").on("card").columns(["status", "id"]).execute();
				// An upload that is sent twice (a retry on a bad connection) makes one card.
				await s
					.createIndex("card_client_key_idx")
					.on("card")
					.column("client_key")
					.unique()
					.where("client_key", "is not", null)
					.execute();

				await s
					.createTable("identity")
					.addColumn("id", "text", (c) => c.primaryKey())
					.addColumn("person_id", "text", (c) => c.notNull().references("person.id"))
					.addColumn("organization_id", "text", (c) => c.references("organization.id"))
					.addColumn("department_local", "text", (c) => c.notNull().defaultTo(""))
					.addColumn("department_latin", "text", (c) => c.notNull().defaultTo(""))
					.addColumn("is_primary", "integer", (c) => c.notNull().defaultTo(0))
					.addColumn("is_current", "integer", (c) => c.notNull().defaultTo(1))
					.addColumn("start_date", "text")
					.addColumn("end_date", "text")
					.addColumn("note", "text", (c) => c.notNull().defaultTo(""))
					.addColumn("sort_order", "integer", (c) => c.notNull().defaultTo(0))
					.addColumn("source_card_id", "text", (c) => c.references("card.id").onDelete("set null"))
					.addColumn("created_at", "text", (c) => c.notNull())
					.addColumn("updated_at", "text", (c) => c.notNull())
					.execute();
				await s.createIndex("identity_person_idx").on("identity").column("person_id").execute();
				await s.createIndex("identity_org_idx").on("identity").column("organization_id").execute();

				await s
					.createTable("identity_title")
					.addColumn("id", "text", (c) => c.primaryKey())
					.addColumn("identity_id", "text", (c) =>
						c.notNull().references("identity.id").onDelete("cascade"),
					)
					.addColumn("title_local", "text", (c) => c.notNull().defaultTo(""))
					.addColumn("title_latin", "text", (c) => c.notNull().defaultTo(""))
					.addColumn("is_current", "integer", (c) => c.notNull().defaultTo(1))
					.addColumn("sort_order", "integer", (c) => c.notNull().defaultTo(0))
					.addColumn("source_card_id", "text", (c) => c.references("card.id").onDelete("set null"))
					.addColumn("created_at", "text", (c) => c.notNull())
					.addColumn("updated_at", "text", (c) => c.notNull())
					.execute();
				await s
					.createIndex("identity_title_identity_idx")
					.on("identity_title")
					.column("identity_id")
					.execute();

				await s
					.createTable("contact_point")
					.addColumn("id", "text", (c) => c.primaryKey())
					.addColumn("person_id", "text", (c) => c.notNull().references("person.id"))
					.addColumn("identity_id", "text", (c) => c.references("identity.id").onDelete("set null"))
					.addColumn("kind", "text", (c) => c.notNull())
					.addColumn("label", "text", (c) => c.notNull().defaultTo(""))
					.addColumn("value", "text", (c) => c.notNull().defaultTo(""))
					.addColumn("value_latin", "text", (c) => c.notNull().defaultTo(""))
					.addColumn("normalized", "text", (c) => c.notNull().defaultTo(""))
					.addColumn("extension", "text", (c) => c.notNull().defaultTo(""))
					.addColumn("is_primary", "integer", (c) => c.notNull().defaultTo(0))
					.addColumn("status", "text", (c) => c.notNull().defaultTo("active"))
					.addColumn("source_card_id", "text", (c) => c.references("card.id").onDelete("set null"))
					.addColumn("sort_order", "integer", (c) => c.notNull().defaultTo(0))
					.addColumn("created_at", "text", (c) => c.notNull())
					.addColumn("updated_at", "text", (c) => c.notNull())
					.execute();
				await s
					.createIndex("contact_point_person_idx")
					.on("contact_point")
					.column("person_id")
					.execute();
				await s
					.createIndex("contact_point_normalized_idx")
					.on("contact_point")
					.columns(["kind", "normalized"])
					.execute();

				await s
					.createTable("card_image")
					.addColumn("id", "text", (c) => c.primaryKey())
					.addColumn("card_id", "text", (c) =>
						c.notNull().references("card.id").onDelete("cascade"),
					)
					.addColumn("side", "text", (c) => c.notNull())
					.addColumn("original_sha", "text", (c) => c.notNull().references("blob.sha256"))
					.addColumn("cropped_sha", "text", (c) => c.references("blob.sha256"))
					.addColumn("thumb_sha", "text", (c) => c.references("blob.sha256"))
					.addColumn("crop_quad_json", "text")
					.addColumn("crop_method", "text", (c) => c.notNull().defaultTo(""))
					.addColumn("rotation", "integer", (c) => c.notNull().defaultTo(0))
					.addColumn("original_width", "integer", (c) => c.notNull())
					.addColumn("original_height", "integer", (c) => c.notNull())
					.addColumn("faces_model", "text", (c) => c.notNull().defaultTo(""))

					.addColumn("created_at", "text", (c) => c.notNull())
					.addColumn("updated_at", "text", (c) => c.notNull())
					.addUniqueConstraint("card_image_side_unique", ["card_id", "side"])
					.execute();

				await s
					.createTable("card_identity")
					.addColumn("card_id", "text", (c) =>
						c.notNull().references("card.id").onDelete("cascade"),
					)
					.addColumn("identity_id", "text", (c) =>
						c.notNull().references("identity.id").onDelete("cascade"),
					)
					.addPrimaryKeyConstraint("card_identity_pk", ["card_id", "identity_id"])
					.execute();
				await s
					.createIndex("card_identity_identity_idx")
					.on("card_identity")
					.column("identity_id")
					.execute();

				await s
					.createTable("qr_payload")
					.addColumn("id", "text", (c) => c.primaryKey())
					.addColumn("card_image_id", "text", (c) =>
						c.notNull().references("card_image.id").onDelete("cascade"),
					)
					.addColumn("format", "text", (c) => c.notNull())
					.addColumn("text", "text", (c) => c.notNull())
					.addColumn("kind", "text", (c) => c.notNull())
					.addColumn("created_at", "text", (c) => c.notNull())
					.execute();
				await s
					.createIndex("qr_payload_image_idx")
					.on("qr_payload")
					.column("card_image_id")
					.execute();

				await s
					.createTable("person_photo")
					.addColumn("id", "text", (c) => c.primaryKey())
					.addColumn("person_id", "text", (c) => c.references("person.id"))
					.addColumn("card_id", "text", (c) => c.references("card.id").onDelete("set null"))
					.addColumn("original_sha", "text", (c) => c.notNull().references("blob.sha256"))
					.addColumn("thumb_sha", "text", (c) => c.notNull().references("blob.sha256"))
					.addColumn("width", "integer", (c) => c.notNull())
					.addColumn("height", "integer", (c) => c.notNull())
					.addColumn("faces_model", "text", (c) => c.notNull().defaultTo(""))
					.addColumn("created_at", "text", (c) => c.notNull())
					.execute();
				await s
					.createIndex("person_photo_person_idx")

					.on("person_photo")
					.column("person_id")
					.execute();

				await s
					.createTable("face")
					.addColumn("id", "text", (c) => c.primaryKey())
					.addColumn("person_photo_id", "text", (c) =>
						c.references("person_photo.id").onDelete("cascade"),
					)
					.addColumn("card_image_id", "text", (c) =>
						c.references("card_image.id").onDelete("cascade"),
					)
					.addColumn("box_json", "text", (c) => c.notNull())
					.addColumn("landmarks_json", "text", (c) => c.notNull())
					.addColumn("score", "real", (c) => c.notNull())
					.addColumn("embedding", sql.raw(binary), (c) => c.notNull())
					.addColumn("model", "text", (c) => c.notNull())
					.addColumn("crop_sha", "text", (c) => c.references("blob.sha256"))
					.addColumn("person_id", "text", (c) => c.references("person.id"))
					.addColumn("assigned_at", "text")
					.addColumn("created_at", "text", (c) => c.notNull())
					.execute();
				await s.createIndex("face_person_idx").on("face").column("person_id").execute();

				await s
					.createTable("face_rejection")
					.addColumn("face_id", "text", (c) =>
						c.notNull().references("face.id").onDelete("cascade"),
					)
					.addColumn("person_id", "text", (c) => c.notNull().references("person.id"))
					.addColumn("created_at", "text", (c) => c.notNull())
					.addPrimaryKeyConstraint("face_rejection_pk", ["face_id", "person_id"])
					.execute();

				await s
					.createTable("tag")
					.addColumn("id", "text", (c) => c.primaryKey())
					.addColumn("name", "text", (c) => c.notNull())
					.addColumn("name_key", "text", (c) => c.notNull())
					.addColumn("category", "text", (c) => c.notNull())
					.addColumn("created_at", "text", (c) => c.notNull())
					.addUniqueConstraint("tag_name_unique", ["category", "name_key"])
					.execute();

				await s
					.createTable("person_tag")
					.addColumn("person_id", "text", (c) => c.notNull().references("person.id"))
					.addColumn("tag_id", "text", (c) => c.notNull().references("tag.id").onDelete("cascade"))
					.addColumn("source", "text", (c) => c.notNull().defaultTo("user"))
					.addColumn("created_at", "text", (c) => c.notNull())
					.addPrimaryKeyConstraint("person_tag_pk", ["person_id", "tag_id"])
					.execute();
				await s.createIndex("person_tag_tag_idx").on("person_tag").column("tag_id").execute();

				await s
					.createTable("review_item")
					.addColumn("id", "text", (c) => c.primaryKey())
					.addColumn("kind", "text", (c) => c.notNull())
					.addColumn("status", "text", (c) => c.notNull().defaultTo("open"))
					.addColumn("card_id", "text", (c) => c.references("card.id").onDelete("cascade"))
					.addColumn("person_id", "text", (c) => c.references("person.id"))
					.addColumn("subject_key", "text", (c) => c.notNull().unique())
					.addColumn("payload_json", "text", (c) => c.notNull())
					.addColumn("resolution_json", "text")
					.addColumn("created_at", "text", (c) => c.notNull())
					.addColumn("resolved_at", "text")
					.execute();
				await s
					.createIndex("review_item_status_idx")
					.on("review_item")
					.columns(["status", "kind"])
					.execute();

				await s
					.createTable("change_log")
					.addColumn("id", "text", (c) => c.primaryKey())
					.addColumn("group_id", "text", (c) => c.notNull())
					.addColumn("entity_type", "text", (c) => c.notNull())
					.addColumn("entity_id", "text", (c) => c.notNull())
					.addColumn("action", "text", (c) => c.notNull())
					.addColumn("before_json", "text")
					.addColumn("after_json", "text")
					.addColumn("actor", "text", (c) => c.notNull())
					.addColumn("created_at", "text", (c) => c.notNull())
					.execute();
				await s
					.createIndex("change_log_entity_idx")
					.on("change_log")
					.columns(["entity_type", "entity_id"])
					.execute();
				await s.createIndex("change_log_group_idx").on("change_log").column("group_id").execute();

				await s
					.createTable("job")
					.addColumn("id", "text", (c) => c.primaryKey())
					.addColumn("kind", "text", (c) => c.notNull())
					.addColumn("payload_json", "text", (c) => c.notNull())
					.addColumn("status", "text", (c) => c.notNull().defaultTo("queued"))
					.addColumn("attempts", "integer", (c) => c.notNull().defaultTo(0))
					.addColumn("max_attempts", "integer", (c) => c.notNull().defaultTo(3))
					.addColumn("run_after", "text", (c) => c.notNull())
					.addColumn("locked_by", "text")
					.addColumn("locked_until", "text")
					.addColumn("last_error", "text", (c) => c.notNull().defaultTo(""))
					.addColumn("result_json", "text")
					.addColumn("dedupe_key", "text")
					.addColumn("created_at", "text", (c) => c.notNull())
					.addColumn("updated_at", "text", (c) => c.notNull())
					.addColumn("finished_at", "text")
					.execute();
				await s.createIndex("job_claim_idx").on("job").columns(["status", "run_after"]).execute();
				// At most one waiting or running job per key; finished jobs do not count.
				await s
					.createIndex("job_dedupe_active_idx")
					.on("job")
					.column("dedupe_key")
					.unique()
					.where(sql.ref("status"), "in", ["queued", "running"])
					.execute();

				await s
					.createTable("setting")
					.addColumn("key", "text", (c) => c.primaryKey())
					.addColumn("value_json", "text", (c) => c.notNull())
					.addColumn("updated_at", "text", (c) => c.notNull())
					.execute();

				await s
					.createTable("session")
					.addColumn("id_hash", "text", (c) => c.primaryKey())
					.addColumn("created_at", "text", (c) => c.notNull())
					.addColumn("expires_at", "text", (c) => c.notNull())
					.addColumn("last_seen_at", "text", (c) => c.notNull())
					.addColumn("user_agent", "text", (c) => c.notNull().defaultTo(""))
					.execute();

				await s
					.createTable("auth_secret")
					.addColumn("key", "text", (c) => c.primaryKey())
					.addColumn("value_json", "text", (c) => c.notNull())
					.addColumn("updated_at", "text", (c) => c.notNull())
					.execute();

				await s
					.createTable("api_token")
					.addColumn("id", "text", (c) => c.primaryKey())
					.addColumn("name", "text", (c) => c.notNull())
					.addColumn("token_hash", "text", (c) => c.notNull().unique())
					.addColumn("token_prefix", "text", (c) => c.notNull())
					.addColumn("scope", "text", (c) => c.notNull().defaultTo("read"))
					.addColumn("created_at", "text", (c) => c.notNull())
					.addColumn("last_used_at", "text")
					.addColumn("revoked_at", "text")
					.execute();
			},

			// biome-ignore lint/suspicious/noExplicitAny: see `up`
			async down(db: Kysely<any>): Promise<void> {
				const tables = [
					"api_token",
					"auth_secret",
					"session",
					"setting",
					"job",
					"change_log",
					"review_item",
					"person_tag",
					"tag",
					"face_rejection",
					"face",
					"person_photo",
					"qr_payload",
					"card_identity",
					"card_image",
					"contact_point",
					"identity_title",
					"identity",
					"card",
					"organization",
					"person",
					"blob",
				];
				for (const table of tables) {
					await db.schema.dropTable(table).ifExists().execute();
				}
			},
		},
		"0002_ai_usage": {
			async up(db) {
				await db.schema
					.createTable("ai_usage")
					.addColumn("id", "text", (c) => c.primaryKey())
					.addColumn("at", "text", (c) => c.notNull())
					.addColumn("month", "text", (c) => c.notNull())
					.addColumn("provider", "text", (c) => c.notNull())
					.addColumn("model", "text", (c) => c.notNull())
					.addColumn("purpose", "text", (c) => c.notNull())
					.addColumn("input_tokens", "integer", (c) => c.notNull().defaultTo(0))
					.addColumn("output_tokens", "integer", (c) => c.notNull().defaultTo(0))
					.addColumn("outcome", "text", (c) => c.notNull())
					.addColumn("error_code", "text", (c) => c.notNull().defaultTo(""))
					.execute();
				await db.schema.createIndex("ai_usage_month_idx").on("ai_usage").column("month").execute();
				await db.schema
					.createIndex("ai_usage_pending_idx")
					.on("ai_usage")
					.column("at")
					.where(sql<boolean>`outcome = 'pending'`)
					.execute();
			},
			async down(db) {
				await db.schema.dropTable("ai_usage").execute();
			},
		},
		"0003_google_sync": {
			async up(db) {
				await db.schema
					.createTable("google_link")
					.addColumn("person_id", "text", (c) =>
						c.primaryKey().references("person.id").onDelete("cascade"),
					)
					.addColumn("resource_name", "text", (c) => c.notNull().unique())
					.addColumn("etag", "text", (c) => c.notNull())
					.addColumn("baseline_json", "text", (c) => c.notNull())
					.addColumn("deleted_in_google", "integer", (c) => c.notNull().defaultTo(0))
					.addColumn("keep_after_merge", "integer", (c) => c.notNull().defaultTo(0))
					.addColumn("last_synced_at", "text", (c) => c.notNull())
					.addColumn("last_error", "text", (c) => c.notNull().defaultTo(""))
					.execute();
			},
			async down(db) {
				await db.schema.dropTable("google_link").execute();
			},
		},
		"0004_card_read_request": {
			async up(db) {
				await db.schema.alterTable("job").addColumn("after_job_id", "text").execute();
			},
			async down(db) {
				await db.schema.alterTable("job").dropColumn("after_job_id").execute();
			},
		},
		"0005_capture_keys": {
			async up(db) {
				// A consumed key outlives the card and must never keep its images alive.
				await db.schema
					.createTable("capture_key")
					.addColumn("client_key", "text", (c) => c.primaryKey().notNull())
					.addColumn("created_at", "text", (c) => c.notNull())
					.execute();
				// Use the query builder so the Postgres schema also applies during staged restores.
				const tables = db.withTables<{
					card: { client_key: string | null; created_at: string };
					capture_key: { client_key: string; created_at: string };
				}>();
				await tables
					.insertInto("capture_key")
					.columns(["client_key", "created_at"])
					.expression(
						tables
							.selectFrom("card")
							.select(["client_key", "created_at"])
							.where("client_key", "is not", null)
							.$narrowType<{ client_key: string }>(),
					)
					.execute();
			},
			async down(db) {
				await db.schema.dropTable("capture_key").execute();
			},
		},
		"0006_person_client_key": {
			async up(db) {
				await db.schema.alterTable("person").addColumn("client_key", "text").execute();
				await db.schema.alterTable("person").addColumn("client_key_hash", "text").execute();
				await db.schema
					.createIndex("person_client_key_idx")
					.on("person")
					.column("client_key")
					.unique()
					.where("client_key", "is not", null)
					.execute();
			},
			async down(db) {
				await db.schema.dropIndex("person_client_key_idx").execute();
				await db.schema.alterTable("person").dropColumn("client_key_hash").execute();
				await db.schema.alterTable("person").dropColumn("client_key").execute();
			},
		},
		"0007_card_reading_settled": {
			async up(db) {
				await db
					.withTables<{
						card: { status: string; extraction_status: string; extraction_error: string };
					}>()
					.updateTable("card")
					.set({ extraction_status: "skipped", extraction_error: "" })
					.where("status", "!=", "draft")
					.where("extraction_status", "in", ["pending", "running"])
					.execute();
			},
			async down() {
				// The schema is unchanged. A downgrade cannot reconstruct abandoned readings.
			},
		},
		"0008_owner_decisions": {
			async up(db) {
				// Recreating either composite key can also reproduce its timestamp and source.
				for (const table of ["person_tag", "face_rejection"])
					await db.schema.alterTable(table).addColumn("copied_by_merge", "text").execute();
			},
			async down(db) {
				for (const table of ["person_tag", "face_rejection"])
					await db.schema.alterTable(table).dropColumn("copied_by_merge").execute();
			},
		},
		"0009_google_import": {
			async up(db) {
				await db.schema
					.createTable("google_import")
					.addColumn("job_id", "text", (c) => c.notNull())
					.addColumn("position", "integer", (c) => c.primaryKey().notNull())
					.addColumn("created_at", "text", (c) => c.notNull())
					.addColumn("email", "text", (c) => c.notNull())
					.addColumn("resource_name", "text", (c) => c.notNull().unique())
					.addColumn("etag", "text", (c) => c.notNull())
					.addColumn("contact_json", "text", (c) => c.notNull())
					.addColumn("summary_json", "text", (c) => c.notNull())
					.addColumn("saved_json", "text")
					.execute();
			},
			async down(db) {
				await db.schema.dropTable("google_import").execute();
			},
		},
		"0010_card_import": {
			async up(db) {
				await db.schema.alterTable("card").addColumn("import_draft_json", "text").execute();
				await db.schema.alterTable("card").addColumn("import_destination_json", "text").execute();
				await db.schema.alterTable("card").addColumn("replace_draft_hash", "text").execute();
			},
			async down(db) {
				await db.schema.alterTable("card").dropColumn("replace_draft_hash").execute();
				await db.schema.alterTable("card").dropColumn("import_destination_json").execute();
				await db.schema.alterTable("card").dropColumn("import_draft_json").execute();
			},
		},
		"0011_card_search": {
			async up(db) {
				await db.schema
					.alterTable("card")
					.addColumn("search_text", "text", (c) => c.notNull().defaultTo(""))
					.execute();
			},
			async down(db) {
				await db.schema.alterTable("card").dropColumn("search_text").execute();
			},
		},
		"0012_name_parts": {
			async up(db) {
				for (const column of nameParts)
					await db.schema
						.alterTable("person")
						.addColumn(column, "text", (c) => c.notNull().defaultTo(""))
						.execute();
			},
			async down(db) {
				for (const column of nameParts)
					await db.schema.alterTable("person").dropColumn(column).execute();
			},
		},
		"0013_card_research": {
			async up(db) {
				await db.schema
					.createTable("card_research")
					.addColumn("id", "text", (c) => c.primaryKey().notNull())
					.addColumn("card_id", "text", (c) =>
						c.notNull().references("card.id").onDelete("cascade"),
					)
					.addColumn("person_id", "text", (c) =>
						c.notNull().references("person.id").onDelete("cascade"),
					)
					.addColumn("version", "integer", (c) => c.notNull())
					.addColumn("status", "text", (c) => c.notNull())
					.addColumn("reason", "text")
					.addColumn("provider", "text", (c) => c.notNull())
					.addColumn("model", "text", (c) => c.notNull())
					.addColumn("query_json", "text", (c) => c.notNull())
					.addColumn("findings_json", "text", (c) => c.notNull())
					.addColumn("created_at", "text", (c) => c.notNull())
					.addColumn("accepted_json", "text")
					.addUniqueConstraint("card_research_version", ["card_id", "version"])
					.addCheckConstraint("card_research_status", sql`status in ('done','empty','failed')`)
					.execute();
				await db.schema
					.createIndex("card_research_person_idx")
					.on("card_research")
					.column("person_id")
					.execute();
			},
			async down(db) {
				await db.schema.dropTable("card_research").execute();
			},
		},
		"0014_reading_compare": {
			async up(db) {
				// Job metadata retains the request order even when a cascade erases an answer.
				await db.schema
					.createTable("reading_compare")
					.addColumn("job_id", "text", (c) =>
						c.primaryKey().notNull().references("job.id").onDelete("cascade"),
					)
					.addColumn("card_id", "text", (c) =>
						c.notNull().references("card.id").onDelete("cascade"),
					)
					.addColumn("person_id", "text", (c) => c.references("person.id").onDelete("cascade"))
					.addColumn("confirmed_at", "text")
					.addColumn("image_rev", "integer", (c) => c.notNull())
					.addColumn("destination_json", "text", (c) => c.notNull())
					.addColumn("reading_json", "text")
					.addColumn("failure", "text")
					.execute();
				await db.schema
					.createIndex("reading_card_idx")
					.on("reading_compare")
					.column("card_id")
					.execute();
				await db.schema
					.createIndex("reading_person_idx")
					.on("reading_compare")
					.column("person_id")
					.execute();
				await db.schema
					.createIndex("job_kind_created_idx")
					.on("job")
					.columns(["kind", "created_at"])
					.execute();
				await db.schema
					.createIndex("job_kind_key_idx")
					.on("job")
					.columns(["kind", "dedupe_key"])
					.execute();
			},
			async down(db) {
				await db.schema.dropIndex("job_kind_key_idx").execute();
				await db.schema.dropIndex("job_kind_created_idx").execute();
				await db.schema.dropTable("reading_compare").execute();
			},
		},
		"0015_google_erasure_legacy": {
			async up(db: Kysely<unknown>) {
				// Freeze the 0011 JSON formats here. The same upgrade runs on the
				// temporary database used to restore a backup.
				type Link = {
					person_id: string;
					baseline_json: string;
					deleted_in_google: number;
					last_error: string;
				};
				type Detail = { id: string };
				const tx = db.withTables<{
					google_link: Link;
					change_log: { id: string; after_json: string | null };
					review_item: {
						id: string;
						person_id: string | null;
						kind: string;
						status: string;
						payload_json: string;
						resolution_json: string | null;
						resolved_at: string | null;
					};
					identity: Detail;
					identity_title: Detail;
					contact_point: Detail;
				}>();
				type Json = Record<string, unknown>;
				function object(value: unknown): Json {
					return value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : {};
				}
				function parse(text: string) {
					try {
						return object(JSON.parse(text));
					} catch {
						return {};
					}
				}
				// Only the slot itself was consulted on reads. Its nested writes
				// are dormant, even if one of those writes exhausted its budget.
				function active(value: unknown) {
					const { values, notes } = object(value);
					return (
						values === null ||
						notes === null ||
						Object.keys(object(values)).length > 0 ||
						(Array.isArray(notes) && notes.length > 0)
					);
				}
				const affected = new Set<string>();
				const revisions = new Set<string>();
				function reset(link: Pick<Link, "person_id" | "baseline_json">) {
					const saved = parse(link.baseline_json);
					if (saved.reset === true) return;
					const { linkId, sharedReservation, erased, mergedSend } = saved;
					const fields = [
						"names",
						"nicknames",
						"organizations",
						"emailAddresses",
						"phoneNumbers",
						"addresses",
						"urls",
						"biographies",
					].map((key) => object(saved[key]));
					// W10.10 used an array with one salt. Later rows used an object
					// keyed by slot, including a renewed hidden biography on Take.
					const marked = fields.filter(
						(field) => field.redacted !== undefined || field.hiddenNote !== undefined,
					);
					if (
						!marked.length &&
						!mergedSend &&
						!saved.hiddenNote &&
						erased !== null &&
						!active(erased) &&
						!active(object(erased).secondary)
					)
						return;
					// A staged send alone is not evidence that anyone was erased.
					for (const field of marked) {
						for (const id of [field.written, field.carriedWritten, field.googleNoteWritten]) {
							if (typeof id === "string") revisions.add(id);
						}
					}
					affected.add(link.person_id);
					return {
						baseline_json: JSON.stringify({
							linkId,
							reset: true,
							contributors: [],
							sharedReservation,
						}),
						deleted_in_google: 1,
						last_error: "",
					};
				}
				// Keyset pages keep the large JSON strings out of memory between
				// batches. The only retained data are affected IDs and revisions.
				async function pages<T>(
					read: (after: string) => Promise<T[]>,
					key: (row: T) => string,
					visit: (row: T) => Promise<void>,
				) {
					let after = "";
					for (;;) {
						const rows = await read(after);
						if (!rows.length) return;
						for (const row of rows) {
							await visit(row);
							after = key(row);
						}
					}
				}
				await pages(
					(after) =>
						tx
							.selectFrom("google_link")
							.select(["person_id", "baseline_json"])
							.where("person_id", ">", after)
							.orderBy("person_id")
							.limit(100)
							.execute(),
					(row) => row.person_id,
					async (row) => {
						const change = reset(row);
						if (change)
							await tx
								.updateTable("google_link")
								.set(change)
								.where("person_id", "=", row.person_id)
								.execute();
					},
				);
				await pages(
					(after) =>
						tx
							.selectFrom("change_log")
							.select(["id", "after_json"])
							.where("after_json", "like", '%"googleLinkBeforeMerge"%')
							.where("id", ">", after)
							.orderBy("id")
							.limit(100)
							.execute(),
					(row) => row.id,
					async (row) => {
						const record = parse(row.after_json ?? "");
						const copy = record.googleLinkBeforeMerge as Link | undefined;
						if (!copy || typeof copy.baseline_json !== "string") return;
						const change = reset(copy);
						if (!change) return;
						Object.assign(copy, change);
						await tx
							.updateTable("change_log")
							.set({ after_json: JSON.stringify(record) })
							.where("id", "=", row.id)
							.execute();
					},
				);
				// The deepest displayed string is received.before.notes.entries[i].value.
				// Do not recurse into arbitrary extensions in an imported archive.
				function masked(value: unknown, depth = 5): boolean {
					if (depth < 0) return false;
					if (value === "…") return true;
					if (Array.isArray(value)) return value.some((item) => masked(item, depth - 1));
					return Object.entries(object(value)).some(
						([key, entry]) => key !== "labels" && masked(entry, depth - 1),
					);
				}
				// A field revision is not a person ID. Follow only revisions tied
				// to hidden fields, and actual detail IDs in the old origin schema.
				const names = new Set([
					"name",
					"nickname",
					"organization",
					"emails",
					"phones",
					"addresses",
					"websites",
					"notes",
					"labels",
				]);
				async function orphaned(payload: Json) {
					const refs = new Set<string>();
					function detail(id: unknown) {
						if (typeof id === "string") refs.add(id);
					}
					detail(payload.destinationRoleId);
					const agreements = object(payload.agreements);
					for (const key of Object.keys(agreements)) if (!names.has(key)) detail(key);
					for (const origin of [payload.localJob, ...Object.values(agreements)]) {
						const { written, roleId, titleIds, summaryIds } = object(origin);
						if (typeof written === "string" && revisions.has(written)) return true;
						detail(roleId);
						if (Array.isArray(titleIds)) titleIds.forEach(detail);
						if (Array.isArray(summaryIds)) summaryIds.flat().forEach(detail);
					}
					const ids = [...refs];
					for (let i = 0; i < ids.length; i += 250) {
						const part = ids.slice(i, i + 250);
						const found = await tx
							.selectFrom("identity")
							.select("id")
							.where("id", "in", part)
							.union(tx.selectFrom("identity_title").select("id").where("id", "in", part))
							.union(tx.selectFrom("contact_point").select("id").where("id", "in", part))
							.execute();
						if (found.length !== part.length) return true;
					}
					return false;
				}
				const at = new Date().toISOString();
				await pages(
					(after) =>
						tx
							.selectFrom("review_item")
							.select(["id", "kind", "person_id", "payload_json"])
							.where("status", "=", "open")
							.where("kind", "in", [
								"google_deleted",
								"google_update",
								"google_conflict",
								"google_merged",
							])
							.where("id", ">", after)
							.orderBy("id")
							.limit(100)
							.execute(),
					(row) => row.id,
					async (row) => {
						const payload = parse(row.payload_json);
						const contact =
							row.kind !== "google_merged" && row.person_id && affected.has(row.person_id);
						if (
							!contact &&
							![payload.mine, payload.google, payload.received, payload.take].some((value) =>
								masked(value),
							) &&
							!(await orphaned(payload))
						)
							return;
						await tx
							.updateTable("review_item")
							.set({ status: "dismissed", resolution_json: '{"reason":"reset"}', resolved_at: at })
							.where("id", "=", row.id)
							.execute();
					},
				);
			},
			async down() {
				// No schema change. The removed private history cannot be recovered.
			},
		},
	};
}
