import { createWriteStream } from "node:fs";
import { stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Writable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { setTimeout as delay } from "node:timers/promises";
import { sql } from "kysely";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { openPromise } from "yauzl";
import { draft } from "../../../test/helpers/drafts.ts";
import { renderTestCard } from "../../../test/helpers/images.ts";
import { legacyMergeRecord } from "../../../test/helpers/legacy-merge.ts";
import { person, wangDaming } from "../../../test/helpers/people.ts";
import {
	createTestRuntime,
	TEST_DIALECT,
	type TestRuntime,
} from "../../../test/helpers/runtime.ts";
import { Hold, readsTable } from "../../../test/helpers/staging.ts";
import { newId } from "../../shared/ids.ts";
import { issueDeviceCookie } from "../auth/device.ts";
import { findBlob, saveBlob } from "../blobs/blobs.ts";
import { sha256Hex } from "../blobs/store.ts";
import { migrateTo, migrateToLatest, openSqlite, schemaVersion } from "../db/connect.ts";
import type { Db, Tx } from "../db/schema.ts";
import * as fold from "../db/search-fold.ts";
import { chunk } from "../db/util.ts";
import { restoreInstallationBackup, writeInstallationBackup } from "../domain/backup.ts";
import { CARD_JOBS } from "../domain/card-queue.ts";
import { createCard, createCardWithDraft, reprocessCard } from "../domain/cards.ts";
import { sweepUnreferencedBlobs } from "../domain/lifecycle.ts";
import { mergePeople, undoMergePeople } from "../domain/merge.ts";
import { savePerson } from "../domain/people.ts";
import { applyPersonEdit } from "../domain/person-edit.ts";
import { cardJobHandlers, reconcileCards } from "../domain/pipeline.ts";
import { searchKeysCurrent } from "../domain/search-keys.ts";
import {
	readFollowupSignatures,
	readSetting,
	updateFollowupSignatures,
	writeSetting,
} from "../domain/settings.ts";
import { claimJob } from "../jobs/queue.ts";
import { createJobWorker } from "../jobs/worker.ts";
import {
	BACKUP_COLUMNS,
	BACKUP_TABLES,
	openVerifiedBackup,
	readBackupManifest,
	restoreBackup,
	verifyBackup,
	writeBackup,
} from "./index.ts";

const at = "2026-12-26T12:00:00.000Z";
const options = {
	appVersion: "1.2.3",
	createdAt: new Date(at),
	schemaVersion: schemaVersion(TEST_DIALECT),
};
const edit = { actor: "test", action: "create", defaultRegion: "TW" } as const;
const setting = (key: string, value: string) => ({
	key,
	value_json: JSON.stringify(value),
	updated_at: at,
});
let source: TestRuntime;
let target: TestRuntime;
let path: string;

beforeEach(async () => {
	source = await createTestRuntime();
	target = await createTestRuntime();
	path = join(source.dataDir, "backup.zip");
});
afterEach(async () => {
	await Promise.all([source.dispose(), target.dispose()]);
});

async function save(includeBlobs?: boolean) {
	return writeBackup(
		source.ctx,
		createWriteStream(path),
		includeBlobs === undefined ? options : { ...options, includeBlobs },
	);
}

async function seed() {
	const { db } = source.ctx;
	const card = await createCard(source.ctx, {
		clientKey: "live-capture",
		front: await renderTestCard(),
		back: await renderTestCard({ format: "png", lines: ["Office"] }),
	});
	const image = await db
		.selectFrom("card_image")
		.selectAll()
		.where("side", "=", "front")
		.executeTakeFirstOrThrow();
	const input = wangDaming();
	for (const role of input.identities) role.cardIds = [card.id];
	const { personId } = await applyPersonEdit(db, at, null, input, {
		...edit,
		sourceCardId: card.id,
	});
	const other = await applyPersonEdit(
		db,
		at,
		null,
		person({ latin: "Ada Example" }, { note: "\nPhoto 🎉" }),
		edit,
	);
	await db.updateTable("card").set({ person_id: personId }).where("id", "=", card.id).execute();
	await db
		.insertInto("person_photo")
		.values({
			id: "photo",
			person_id: personId,
			card_id: card.id,
			original_sha: image.original_sha,
			thumb_sha: image.thumb_sha ?? image.original_sha,
			width: image.original_width,
			height: image.original_height,
			faces_model: "",
			created_at: at,
		})
		.execute();
	await db
		.insertInto("qr_payload")
		.values({
			id: "qr",
			card_image_id: image.id,
			format: "qr",
			text: "https://example.com",
			kind: "url",
			created_at: at,
		})
		.execute();
	const embedding = Buffer.from(Array.from({ length: 512 }, (_, i) => i % 256));
	await db
		.insertInto("face")
		.values({
			id: "face",
			person_photo_id: "photo",
			card_image_id: null,
			box_json: "[1,2,3,4]",
			landmarks_json: "[]",
			score: 0.875,
			embedding,
			model: "SFace",
			crop_sha: image.thumb_sha,
			person_id: personId,
			assigned_at: at,
			created_at: at,
		})
		.execute();
	await db
		.insertInto("face_rejection")
		.values({ face_id: "face", person_id: other.personId, created_at: at })
		.execute();
	await db
		.insertInto("review_item")
		.values({
			id: "review",
			kind: "field_uncertain",
			status: "open",
			card_id: card.id,
			person_id: personId,
			subject_key: "subject",
			payload_json: "{}",
			resolution_json: null,
			created_at: at,
			resolved_at: null,
		})
		.execute();
	await db.insertInto("setting").values(setting("theme", "light")).execute();
	await writeSetting(db, at, "research", { enabled: true });
	await db
		.insertInto("card_research")
		.values({
			id: newId(),
			card_id: card.id,
			person_id: personId,
			version: 1,
			status: "done",
			reason: null,
			provider: "openai",
			model: "mock-gpt-small",
			query_json: JSON.stringify({
				name: input.name,
				organization: input.identities[0]?.organization,
				titles: input.identities[0]?.titles.map((t) => t.title),
			}),
			findings_json: JSON.stringify([
				{
					text: "Edits the journal.",
					sources: [{ title: "Journal", url: "https://example.org/journal" }],
				},
			]),
			created_at: at,
			accepted_json: "[0]",
		})
		.execute();
	await writeSetting(db, at, "aiLimits", {
		monthlyCalls: 20,
		monthlyTokens: 5000,
		warningPercent: 70,
	});
	await db
		.insertInto("google_link")
		.values({
			person_id: personId,
			resource_name: "people/c1",
			etag: "rev1",
			baseline_json: JSON.stringify({ names: { mine: [], google: [], updateTime: at } }),
			deleted_in_google: 1,
			keep_after_merge: 1,
			last_synced_at: at,
			last_error: "",
		})
		.execute();
	await db
		.insertInto("ai_usage")
		.values({
			id: newId(),
			at,
			month: "2026-12",
			provider: "openai",
			model: "mock-gpt-small",
			purpose: "card_read",
			input_tokens: 123,
			output_tokens: 45,
			outcome: "ok",
			error_code: "",
		})
		.execute();
	await db
		.insertInto("api_token")
		.values({
			id: "token",
			name: "reader",
			token_hash: sha256Hex(Buffer.from("fixture")),
			token_prefix: "abc",
			scope: "read",
			created_at: at,
			last_used_at: null,
			revoked_at: null,
		})
		.execute();
	await db
		.insertInto("session")
		.values({
			id_hash: "session",
			created_at: at,
			expires_at: at,
			last_seen_at: at,
			user_agent: "test",
		})
		.execute();
	await issueDeviceCookie(db, new Date(at));
	await db
		.insertInto("google_import")
		.values({
			job_id: "preview",
			position: 1,
			created_at: at,
			email: "owner@example.com",
			resource_name: "people/private",
			etag: "original",
			contact_json: '{"note":"private Google preview"}',
			summary_json: "{}",
			saved_json: null,
		})
		.execute();
	await db
		.insertInto("auth_secret")
		.values({ key: "passphrase", value_json: '{"hash":"source"}', updated_at: at })
		.execute();
	await db
		.insertInto("job")
		.values({
			id: "job",
			kind: "test",
			payload_json: "{}",
			status: "queued",
			attempts: 0,
			max_attempts: 3,
			run_after: at,
			locked_by: null,
			locked_until: null,
			last_error: "",
			result_json: null,
			dedupe_key: null,
			after_job_id: null,
			created_at: at,
			updated_at: at,
			finished_at: null,
		})
		.execute();
	return { embedding, image };
}

it("retains person creation keys and fingerprints across backup and restore", async () => {
	const input = { edit: wangDaming(), baseUpdatedAt: null, clientKey: "backup-retry" };
	const original = await savePerson(source.ctx, null, input, "owner");
	const keys = (db: Db) =>
		db.selectFrom("person").select(["id", "client_key", "client_key_hash"]).execute();
	const before = await keys(source.ctx.db);
	expect(before).toEqual([
		{
			id: original.id,
			client_key: input.clientKey,
			client_key_hash: expect.stringMatching(/^[a-f0-9]{64}$/),
		},
	]);
	await save();
	await restoreBackup(target.ctx, path, options);
	expect((await savePerson(target.ctx, null, input, "owner")).id).toBe(original.id);
	expect(await keys(target.ctx.db)).toEqual(before);
});

it("covers the migrated tables, ordered columns and binary fields", async () => {
	const actual = await source.ctx.db.introspection.getTables();
	expect(actual.map((t) => t.name).sort()).toEqual(
		[
			...BACKUP_TABLES.map((t) => t.name),
			"session",
			"job",
			"auth_secret",
			"google_import",
			"reading_compare",
		].sort(),
	);
	// What each database calls a column of bytes.
	const bytes = source.database.dialect === "postgres" ? "bytea" : "blob";
	for (const { name, binary } of BACKUP_TABLES) {
		const columns = actual.find((t) => t.name === name)?.columns ?? [];
		expect(columns.map((c) => c.name)).toEqual(BACKUP_COLUMNS[name]);
		expect(columns.filter((c) => c.dataType.toLowerCase() === bytes).map((c) => c.name)).toEqual(
			binary,
		);
	}
});

it.each(["image/svg+xml", "text/html"])(
	"rejects %s blob rows before writing anything",
	async (mime) => {
		await createCard(source.ctx, { front: await renderTestCard() });
		await source.ctx.db
			.updateTable("blob")
			.set({ mime })
			.where("mime", "=", "image/jpeg")
			.execute();
		await save();
		using put = vi.spyOn(target.ctx.blobs, "put");
		const invalid = { code: "bad_request", message: expect.stringMatching(/type/i) };
		await expect(restoreBackup(target.ctx, path, options)).rejects.toMatchObject(invalid);
		await expect(verifyBackup(path)).rejects.toMatchObject(invalid);
		expect(await target.ctx.db.selectFrom("blob").selectAll().execute()).toEqual([]);
		expect(await target.ctx.db.selectFrom("card").selectAll().execute()).toEqual([]);
		expect(put).not.toHaveBeenCalled();
	},
);

it("applies the target expansion limit to both paths and previously inspected backups", async () => {
	await createCard(source.ctx, { front: await renderTestCard() });
	await save();
	const archive = await openVerifiedBackup(path);
	try {
		using put = vi.spyOn(target.ctx.blobs, "put");
		target.config.maxRestoreBytes = Math.floor((archive.expandedBytes - 1) / 4);
		for (const input of [path, archive]) {
			await expect(restoreBackup(target.ctx, input, options)).rejects.toMatchObject({
				code: "bad_request",
				details: { reason: "backup_expanded_size" },
			});
		}
		expect(put).not.toHaveBeenCalled();
		target.config.maxRestoreBytes++;
		expect((await restoreBackup(target.ctx, archive, options)).blobsWritten).toBeGreaterThan(0);
	} finally {
		archive.zip.close();
	}
});

it("checks archive picture types again before uploading any bytes", async () => {
	await createCard(source.ctx, { front: await renderTestCard() });
	await save();
	const archive = await openVerifiedBackup(path);
	try {
		using put = vi.spyOn(target.ctx.blobs, "put");
		const last = [...archive.blobs.keys()].at(-1);
		if (!last) throw new Error("Missing picture");
		archive.mime.set(last, "text/html");
		await expect(restoreBackup(target.ctx, archive, options)).rejects.toMatchObject({
			code: "bad_request",
		});
		expect(put).not.toHaveBeenCalled();
	} finally {
		archive.zip.close();
	}
});

it("backfills consumed keys when upgrading a 0004 installation", async () => {
	const { ctx, database } = source;
	const front = await renderTestCard();
	const clientKey = "pre-upgrade";
	const { id } = await createCard(ctx, { front, clientKey });
	await createCard(ctx, { front });
	await migrateTo(database, "0004_card_read_request");
	await migrateToLatest(database);
	expect(await ctx.db.selectFrom("capture_key").selectAll().execute()).toEqual([
		{ client_key: clientKey, created_at: expect.any(String) },
	]);
	expect(await createCard(ctx, { front, clientKey })).toMatchObject({ id, created: false });
	await ctx.db.deleteFrom("card").where("id", "=", id).execute();
	await expect(createCard(ctx, { front, clientKey })).rejects.toMatchObject({
		code: "conflict",
		details: { reason: "capture_deleted" },
	});
});

it("settles unfinished readings outside drafts on upgrade and restore from 0006", async () => {
	const { ctx, database } = source;
	const schemaVersion = "0006_person_client_key";
	// Write the rows while the current writers' columns still exist.
	const owner = await savePerson(ctx, null, { edit: wangDaming(), baseUpdatedAt: null }, "owner");
	const front = await renderTestCard();
	const confirmed = await createCard(ctx, { front });
	const archived = await createCard(ctx, { front });
	const draft = await createCard(ctx, { front });
	await migrateTo(database, schemaVersion);
	await ctx.db
		.updateTable("card")
		.set({ extraction_status: "running", extraction_error: "retrying" })
		.execute();
	await ctx.db
		.updateTable("card")
		.set({ status: "confirmed", person_id: owner.id, confirmed_at: at })
		.where("id", "=", confirmed.id)
		.execute();
	await ctx.db
		.updateTable("card")
		.set({ status: "archived", extraction_status: "pending" })
		.where("id", "=", archived.id)
		.execute();
	await writeBackup(ctx, createWriteStream(path), { ...options, schemaVersion });
	await migrateToLatest(database);
	await restoreBackup(target.ctx, path, options);
	for (const db of [ctx.db, target.ctx.db]) {
		const cards = await db
			.selectFrom("card")
			.select(["id", "extraction_status", "extraction_error"])
			.execute();
		expect(cards).toEqual(
			expect.arrayContaining([
				{ id: confirmed.id, extraction_status: "skipped", extraction_error: "" },
				{ id: archived.id, extraction_status: "skipped", extraction_error: "" },
				{ id: draft.id, extraction_status: "running", extraction_error: "retrying" },
			]),
		);
	}
});

it("round trips every persistent table, real card images and all 512 embedding bytes", async () => {
	const { image, embedding } = await seed();
	const png = await saveBlob(source.ctx, source.ctx.db, {
		bytes: await renderTestCard({ format: "png" }),
		mime: "image/png",
	});
	await source.ctx.db
		.updateTable("card_image")
		.set({ cropped_sha: png })
		.where("id", "=", image.id)
		.execute();
	// A file no record mentions, and an image whose card was deleted but not swept yet: neither
	// belongs in a backup.
	const orphan = Buffer.from("orphan");
	await source.ctx.blobs.put(sha256Hex(orphan), orphan, "application/octet-stream");
	const deleted = await createCard(source.ctx, {
		clientKey: "deleted-capture",
		front: await renderTestCard({ lines: ["已刪除的名片"] }),
	});
	const deletedShas = (
		await source.ctx.db
			.selectFrom("card_image")
			.select(["original_sha", "cropped_sha", "thumb_sha"])
			.where("card_id", "=", deleted.id)
			.execute()
	).flatMap((row) =>
		[row.original_sha, row.cropped_sha, row.thumb_sha].filter((sha) => sha !== null),
	);
	expect(deletedShas.length).toBeGreaterThan(0);
	await source.ctx.db.deleteFrom("card").where("id", "=", deleted.id).execute();
	const left = [sha256Hex(orphan), ...deletedShas];
	await target.ctx.blobs.put(
		image.original_sha,
		await source.ctx.blobs.get(image.original_sha),
		"image/jpeg",
	);
	const manifest = await save();
	expect(manifest).toMatchObject({
		format: "my-network-backup",
		version: 1,
		createdAt: at,
		appVersion: options.appVersion,
		schemaVersion: options.schemaVersion,
		missingBlobs: [],
	});
	expect(await readBackupManifest(path)).toEqual(manifest);
	expect(await verifyBackup(path)).toEqual(manifest);
	let last = "";
	const check = await openPromise(path);
	for await (const entry of check.eachEntry()) {
		last = entry.fileName;
		expect(entry.fileName).not.toBe("data/google_import.ndjson");
		expect(entry.fileName).not.toBe("data/reading_compare.ndjson");
		expect(entry.compressionMethod).toBe(entry.fileName.startsWith("blobs/") ? 0 : 8);
		if (entry.fileName === "data/face.ndjson") {
			const bytes = await buffer(await check.openReadStreamPromise(entry));
			expect(bytes.at(-1)).toBe(10);
			const row = JSON.parse(bytes.toString());
			expect(Object.keys(row)).toEqual(BACKUP_COLUMNS.face);
			expect(row.embedding).toEqual({ $bytes: embedding.toString("base64") });
		}
	}
	expect(last).toBe("manifest.json");
	const report = await restoreBackup(target.ctx, path, options);
	const types = await target.ctx.db
		.selectFrom("blob")
		.select("mime")
		.distinct()
		.orderBy("mime")
		.execute();
	expect(types.map((row) => row.mime)).toEqual(["image/jpeg", "image/png", "image/webp"]);
	expect(report.blobsSkipped).toBe(1);
	expect(report.blobsWritten).toBe(manifest.blobs.count - 1);
	expect(report.manifest).toEqual(manifest);
	expect(report.rows.capture_key).toBe(2);
	await expect(
		createCard(target.ctx, { clientKey: "deleted-capture", front: orphan }),
	).rejects.toMatchObject({
		code: "conflict",
		details: { reason: "capture_deleted" },
	});
	for (const table of BACKUP_TABLES) {
		const read = async (db: Db) => {
			let query = db.selectFrom(table.name).selectAll();
			for (const key of table.primaryKey) query = query.orderBy(db.dynamic.ref(key));
			const rows: Record<string, unknown>[] = await query.execute();
			return table.name === "blob"
				? rows.filter((row) => !left.includes(String(row.sha256)))
				: rows;
		};
		const rows = await read(source.ctx.db);
		expect(rows.length, table.name).toBeGreaterThan(0);
		expect(await read(target.ctx.db), table.name).toStrictEqual(rows);
		expect(report.rows[table.name]).toBe(rows.length);
	}
	let bytes = 0;
	for await (const key of source.ctx.blobs.list()) {
		if (left.includes(key)) {
			expect(await target.ctx.blobs.exists(key), key).toBe(false);
			continue;
		}
		const stored = await target.ctx.blobs.get(key);
		expect(stored.equals(await source.ctx.blobs.get(key))).toBe(true);
		bytes += stored.length;
	}
	expect(bytes).toBe(manifest.blobs.bytes);
	expect(
		await target.ctx.db.selectFrom("blob").select("sha256").where("sha256", "in", left).execute(),
	).toEqual([]);
	for (const table of [
		"session",
		"job",
		"auth_secret",
		"google_import",
		"reading_compare",
	] as const) {
		expect(await target.ctx.db.selectFrom(table).selectAll().execute()).toEqual([]);
	}
});

it("restores a pending Read again as one reading without its old queue dependency", async () => {
	const { ctx } = source;
	const { id } = await createCard(ctx, { front: await renderTestCard() });
	await createJobWorker(ctx, cardJobHandlers(ctx).pictures).idle();
	expect(
		await claimJob(ctx, ctx.now().toISOString(), {
			workerId: "reader",
			leaseMs: 60_000,
			kinds: [CARD_JOBS.read],
		}),
	).toMatchObject({ kind: CARD_JOBS.read });
	await reprocessCard(ctx, id, { replaceDraft: false });
	await save();
	await restoreBackup(target.ctx, path, options);
	expect(await reconcileCards(target.ctx, "startup")).toMatchObject({ read: 1, failed: 0 });
	expect(
		await target.ctx.db.selectFrom("job").select(["kind", "status", "after_job_id"]).execute(),
	).toEqual([{ kind: CARD_JOBS.read, status: "queued", after_job_id: null }]);
});

it("restores follow-up wording consent and ordered signatures from a native backup", async () => {
	const history = { signatures: ["測試署名\nSecond line", "Earlier"] };
	await writeSetting(source.ctx.db, at, "followupSignatures", history);
	await writeSetting(source.ctx.db, at, "followupWording", { enabled: true });
	await writeInstallationBackup(source.ctx, createWriteStream(path));
	await restoreInstallationBackup(target.ctx, path);
	expect(await readFollowupSignatures(target.ctx.db)).toEqual(history);
	expect(await readSetting(target.ctx.db, "followupWording")).toEqual({ enabled: true });
});

it("preserves unreadable signatures after native restore until explicit clear", async () => {
	const row = {
		key: "followupSignatures",
		value_json: ' { "signatures": ["old"], "version": 2 } ',
		updated_at: at,
	};
	await source.ctx.db.insertInto("setting").values(row).execute();
	await writeInstallationBackup(source.ctx, createWriteStream(path));
	await restoreInstallationBackup(target.ctx, path);
	const stored = () =>
		target.ctx.db.selectFrom("setting").selectAll().where("key", "=", row.key).executeTakeFirst();
	expect(await stored()).toEqual(row);
	await expect(updateFollowupSignatures(target.ctx, "new")).rejects.toMatchObject({
		code: "conflict",
		details: { reason: "signatures_unreadable" },
	});
	expect(await stored()).toEqual(row);
	expect(await updateFollowupSignatures(target.ctx, null)).toEqual({ signatures: [] });
	expect(await updateFollowupSignatures(target.ctx, "new")).toEqual({ signatures: ["new"] });
});

it("keeps local settings, adds absent keys and counts only inserted rows after filtering", async () => {
	await source.ctx.db
		.insertInto("setting")
		.values([setting("a", "backup"), setting("b", "new"), setting("c", "skip")])
		.execute();
	await target.ctx.db
		.insertInto("setting")
		.values([setting("a", "local"), setting("d", "target")])
		.execute();
	await save();
	const report = await restoreBackup(target.ctx, path, {
		...options,
		keepExisting: ["setting"],
		skipRow: (table, row) => table === "setting" && row.key === "c",
	});
	expect(report.rows.setting).toBe(1);
	expect(await target.ctx.db.selectFrom("setting").selectAll().orderBy("key").execute()).toEqual([
		setting("a", "local"),
		setting("b", "new"),
		setting("d", "target"),
		expect.objectContaining({
			key: "searchKeyVersion",
			value_json: String(fold.SEARCH_KEY_VERSION),
		}),
	]);
});

it("refuses a nonempty installation before writing any blobs", async () => {
	await createCard(source.ctx, { front: await renderTestCard() });
	await save();
	const local = await applyPersonEdit(target.ctx.db, at, null, wangDaming(), edit);
	await expect(restoreBackup(target.ctx, path, options)).rejects.toMatchObject({
		code: "conflict",
		message: expect.stringMatching(/new installation/),
	});
	expect(await target.ctx.db.selectFrom("person").select("id").execute()).toEqual([
		{ id: local.personId },
	]);
	expect((await target.ctx.blobs.list()[Symbol.asyncIterator]().next()).done).toBe(true);
});

it.each([0, fold.SEARCH_KEY_VERSION])(
	"rebuilds stale keys on direct restore with marker %i",
	async (version) => {
		const { db } = source.ctx;
		await applyPersonEdit(db, at, null, person({ local: "張偉" }), edit);
		await createCardWithDraft(source.ctx, {
			front: await renderTestCard(),
			draft: draft({ local: "臺灣星紙" }, []),
		});
		await db.updateTable("card").set({ search_text: "obsolete" }).execute();
		await db.updateTable("person").set({ name_key_local: "張偉", search_text: "張偉" }).execute();
		await db
			.updateTable("setting")
			.set({ value_json: String(version) })
			.where("key", "=", "searchKeyVersion")
			.execute();
		await save();
		using stage = vi.spyOn(target.ctx, "withStaging");
		await restoreBackup(target.ctx, path, options);
		expect(stage).not.toHaveBeenCalled();
		expect(await target.ctx.db.selectFrom("card").select("search_text").execute()).toEqual([
			{ search_text: "台湾星纸" },
		]);
		expect(await target.ctx.db.selectFrom("person").selectAll().execute()).toMatchObject([
			{ name_local: "張偉", name_key_local: "张伟", search_text: "张伟" },
		]);
		expect(await searchKeysCurrent(target.ctx.db)).toBe(true);
	},
);

it("repairs a swept restore image and keeps an unrelated pending upload", async () => {
	const { image } = await seed();
	const manifest = await save();
	const { ctx } = target;
	const bytes = await source.ctx.blobs.get(image.original_sha);
	await saveBlob({ ...ctx, now: () => new Date(0) }, ctx.db, { bytes, mime: "image/jpeg" });
	const pending = await saveBlob(ctx, ctx.db, {
		bytes: await renderTestCard({ lines: ["Pending"] }),
		mime: "image/jpeg",
	});
	// The restore found the original in storage. Sweep it while uploading another picture.
	const put = ctx.blobs.put.bind(ctx.blobs);
	using upload = vi.spyOn(ctx.blobs, "put").mockImplementationOnce(async (...args) => {
		expect(await sweepUnreferencedBlobs(ctx)).toEqual({ blobs: 1, bytes: bytes.length });
		await put(...args);
	});
	const report = await restoreBackup(ctx, path, options);
	expect(report.blobsWritten).toBe(manifest.blobs.count);
	expect(upload).toHaveBeenCalledTimes(manifest.blobs.count);
	expect((await ctx.blobs.get(image.original_sha)).equals(bytes)).toBe(true);
	expect(await findBlob(ctx.db, pending)).toBeDefined();
});

it("leaves a concurrent save intact when cleaning up a failed restore", async () => {
	const { image } = await seed();
	await save();
	const { ctx } = target;
	const bytes = await source.ctx.blobs.get(image.original_sha);
	const put = ctx.blobs.put.bind(ctx.blobs);
	using upload = vi.spyOn(ctx.blobs, "put").mockImplementation(async (...args) => {
		await put(...args);
		if (args[0] === image.original_sha) {
			upload.mockRestore();
			await saveBlob(ctx, ctx.db, { bytes, mime: "image/jpeg" });
		}
	});
	await expect(
		restoreBackup(ctx, path, { ...options, skipRow: (table) => table === "tag" }),
	).rejects.toMatchObject({ code: "internal" });
	expect(await findBlob(ctx.db, image.original_sha)).toBeDefined();
	const files = [];
	for await (const key of ctx.blobs.list()) files.push(key);
	expect(files).toEqual([image.original_sha]);
});

it("rolls back the whole direct restore if rebuilding search keys fails", async () => {
	const { image } = await seed();
	const manifest = await save();
	expect(manifest.blobs.count).toBeGreaterThan(1);
	const { db, blobs } = target.ctx;
	await blobs.put(image.original_sha, await source.ctx.blobs.get(image.original_sha), "image/jpeg");
	await db.insertInto("setting").values(setting("a", "keep")).execute();
	const settings = () => db.selectFrom("setting").selectAll().orderBy("key").execute();
	const before = await settings();
	const original = fold.rebuildSearchKeys;
	const failure = new Error("rebuild failed");
	using rebuild = vi
		.spyOn(fold, "rebuildSearchKeys")
		.mockImplementationOnce(async (tx, readers) => {
			await original(tx, readers);
			throw failure;
		});
	await expect(restoreBackup(target.ctx, path, options)).rejects.toMatchObject({
		code: "internal",
		cause: failure,
	});
	expect(rebuild).toHaveBeenCalledOnce();
	const files = [];
	for await (const key of blobs.list()) files.push(key);
	expect(files).toEqual([image.original_sha]);
	expect(await settings()).toEqual(before);
	for (const { name } of BACKUP_TABLES) {
		if (name !== "setting")
			expect(await db.selectFrom(name).selectAll().execute(), name).toEqual([]);
	}
});

it("names both schema versions in a conflict", async () => {
	await save();
	await expect(
		restoreBackup(target.ctx, path, { schemaVersion: "0003_new" }),
	).rejects.toMatchObject({
		code: "conflict",
		details: { backupSchema: options.schemaVersion, installationSchema: "0003_new" },
	});
});

it("rolls back deletes and earlier inserts when a foreign key fails", async () => {
	await applyPersonEdit(source.ctx.db, at, null, wangDaming(), edit);
	await target.ctx.db.insertInto("setting").values(setting("a", "keep")).execute();
	const settings = () => target.ctx.db.selectFrom("setting").selectAll().orderBy("key").execute();
	const before = await settings();
	await save();
	await expect(
		restoreBackup(target.ctx, path, { ...options, skipRow: (table) => table === "tag" }),
	).rejects.toMatchObject({ name: "AppError" });
	expect(await settings()).toEqual(before);
	expect(await target.ctx.db.selectFrom("person").selectAll().execute()).toEqual([]);
});

it("omits all files for a database-only archive and reports genuinely missing files", async () => {
	await createCard(source.ctx, { front: await renderTestCard() });
	const { sha256: key } = await source.ctx.db
		.selectFrom("blob")
		.select("sha256")
		.executeTakeFirstOrThrow();
	await source.ctx.blobs.delete(key);
	const dbOnly = await save(false);
	expect(dbOnly).toMatchObject({ blobs: { count: 0, bytes: 0 }, missingBlobs: [] });
	const report = await restoreBackup(target.ctx, path, options);
	expect(report.rows.blob).toBeGreaterThan(0);
	expect(report.blobsWritten).toBe(0);
	const complete = await save();
	expect(complete.missingBlobs).toEqual([key]);
	expect(await verifyBackup(path)).toEqual(complete);
});

it("handles output failure and cancellation while writing", async () => {
	const failing = new Writable({
		write(_chunk, _enc, done) {
			done(new Error("disk full"));
		},
	});
	await expect(writeBackup(source.ctx, failing, options)).rejects.toMatchObject({
		code: "internal",
	});
	const controller = new AbortController();
	const sink = new Writable({
		write(_chunk, _enc, done) {
			controller.abort();
			done();
		},
	});
	await expect(
		writeBackup(source.ctx, sink, { ...options, signal: controller.signal }),
	).rejects.toMatchObject({ code: "bad_request", message: "Cancelled" });
});

it("cancels during restore and rolls back the transaction", async () => {
	await applyPersonEdit(source.ctx.db, at, null, wangDaming(), edit);
	await save();
	const controller = new AbortController();
	await expect(
		restoreBackup(target.ctx, path, {
			...options,
			signal: controller.signal,
			skipRow(table) {
				if (table === "change_log") controller.abort();
				return false;
			},
		}),
	).rejects.toMatchObject({ code: "bad_request", message: "Cancelled" });
	expect(await target.ctx.db.selectFrom("person").selectAll().execute()).toEqual([]);
});

it("pages through a repeated first key in a composite primary key", async () => {
	const db = source.ctx.db;
	const { personId } = await applyPersonEdit(db, at, null, person({ latin: "Example" }), edit);
	const tags = Array.from({ length: 505 }, (_, i) => ({
		id: String(i),
		name: String(i),
		name_key: String(i),
		category: "industry" as const,
		created_at: at,
	}));
	for (const batch of chunk(tags, 100)) {
		await db.insertInto("tag").values(batch).execute();
		await db
			.insertInto("person_tag")
			.values(
				batch.map((tag) => ({
					person_id: personId,
					tag_id: tag.id,
					source: "user" as const,
					created_at: at,
				})),
			)
			.execute();
	}
	await save();
	const report = await restoreBackup(target.ctx, path, options);
	expect(report.rows.person_tag).toBe(tags.length);
});

it.each(["person", "organization", "change_log"] as const)(
	"restores 2,000 repetitive %s records without pictures",
	async (table) => {
		const rows = sql`with recursive seq(i) as (select 1 union all select i+1 from seq where i<2000)`;
		const note = "Follow up. ".repeat(350);
		const id = sql`cast(i as text)`;
		const { db } = source.ctx;
		if (table === "change_log") {
			await db
				.insertInto(table)
				.columns([
					"id",
					"group_id",
					"entity_type",
					"entity_id",
					"action",
					"after_json",
					"actor",
					"created_at",
				])
				.expression(
					sql`${rows} select ${id},'batch','person',${id},'update',${JSON.stringify({ note })},'owner',${at} from seq`,
				)
				.execute();
		} else {
			await db
				.insertInto(table)
				.columns(["id", "note", "created_at", "updated_at"])
				.expression(sql`${rows} select ${id},${note},${at},${at} from seq`)
				.execute();
		}
		// This later table is also over 100:1 alone. Storing the earlier
		// table leaves enough room to compress it in the aggregate.
		await db
			.insertInto("setting")
			.values(setting("later", "x".repeat(512 * 1024)))
			.execute();
		const manifest = await save();
		expect(manifest.blobs.count).toBe(0);
		const archive = await openVerifiedBackup(path);
		try {
			expect(archive.tables.get(table)?.deflated).toBe(false);
			expect(archive.tables.get("setting")?.deflated).toBe(true);
			const report = await restoreBackup(target.ctx, archive, options);
			expect(report.rows[table]).toBe(2000);
		} finally {
			archive.zip.close();
		}
		const record = await target.ctx.db
			.selectFrom(table)
			.selectAll()
			.where("id", "=", "2000")
			.executeTakeFirstOrThrow();
		expect(record).toMatchObject(
			table === "change_log" ? { after_json: JSON.stringify({ note }) } : { note },
		);
	},
);

it("backs up and restores 5,000 people", async () => {
	const db = source.ctx.db;
	await applyPersonEdit(db, at, null, person({ local: "測試", latin: "Example" }), edit);
	const template = await db.selectFrom("person").selectAll().executeTakeFirstOrThrow();
	await db.deleteFrom("change_log").execute();
	await db.deleteFrom("person").execute();
	await db.transaction().execute(async (tx) => {
		for (let i = 0; i < 5000; i += 40) {
			const rows = Array.from({ length: 40 }, (_, j) => ({
				...template,
				id: String(i + j).padStart(5, "0"),
				name_latin: `Example ${i + j}`,
			}));
			await tx.insertInto("person").values(rows).execute();
		}
	});
	const baseline = process.memoryUsage.rss();
	let peak = baseline;
	const sample = () => {
		peak = Math.max(peak, process.memoryUsage.rss());
	};
	const timer = setInterval(sample, 2);
	try {
		const start = performance.now();
		const manifest = await save();
		const written = performance.now();
		const report = await restoreBackup(target.ctx, path, options);
		const restored = performance.now();
		sample();
		expect(manifest.tables.find((t) => t.name === "person")?.rows).toBe(5000);
		expect(report.rows.person).toBe(5000);
		const total = await target.ctx.db
			.selectFrom("person")
			.select((eb) => eb.fn.countAll<number>().as("count"))
			.executeTakeFirstOrThrow();
		expect(total.count).toBe(5000);
		process.stdout.write(
			`5000 people: ${(await stat(path)).size} bytes, write ${(written - start).toFixed(1)} ms, restore including verification ${(restored - written).toFixed(1)} ms, sampled peak RSS delta ${peak - baseline} bytes\n`,
		);
	} finally {
		clearInterval(timer);
	}
});

it("lets a writer commit between table reads and restores the pre-write snapshot", async () => {
	const { db } = source.ctx;
	const before = setting("concurrent", "before");
	const after = setting("concurrent", "after");
	await db.insertInto("setting").values(before).execute();
	// Pause after a real SELECT has pinned the snapshot, before the setting
	// table. ZIP output only starts after all tables are read.
	const hold = new Hold(readsTable("person"));
	let tx!: Tx;
	source.ctx.withSnapshot = (work) =>
		source.database.withSnapshot((snapshot) => {
			tx = snapshot;
			return work(snapshot.withPlugin(hold));
		});
	const dump = save();
	try {
		await expect(Promise.race([hold.reached, dump])).resolves.toBeUndefined();
		if (TEST_DIALECT === "postgres") {
			const state = await sql`
				select current_setting('transaction_isolation') as isolation,
					current_setting('transaction_read_only') as readonly,
					current_setting('extra_float_digits') as digits,
					exists(select from pg_locks where pid = pg_backend_pid() and locktype = 'advisory') as locked
			`.execute(tx);
			expect(state.rows).toEqual([
				{ isolation: "repeatable read", readonly: "on", digits: "3", locked: false },
			]);
		}
		const write = db
			.transaction()
			.execute((writer) =>
				writer
					.updateTable("setting")
					.set({ value_json: after.value_json })
					.where("key", "=", before.key)
					.executeTakeFirstOrThrow(),
			);
		await expect(Promise.race([write, delay(3000, null, { ref: false })])).resolves.toMatchObject({
			numUpdatedRows: 1n,
		});
	} finally {
		hold.release();
		await dump;
	}
	await restoreBackup(target.ctx, path, options);
	const read = (db: Db) =>
		db.selectFrom("setting").selectAll().where("key", "=", before.key).executeTakeFirstOrThrow();
	expect(await read(db)).toEqual(after);
	expect(await read(target.ctx.db)).toEqual(before);
});

it("backs up private in-memory SQLite through its original connection", async () => {
	const memory = openSqlite(":memory:");
	try {
		await migrateToLatest(memory);
		await memory.db.insertInto("setting").values(setting("memory", "kept")).execute();
		const manifest = await writeBackup(
			{ ...memory, blobs: source.ctx.blobs, config: source.config },
			createWriteStream(path),
			{
				...options,
				schemaVersion: schemaVersion("sqlite"),
			},
		);
		expect(manifest.tables.find((table) => table.name === "setting")?.rows).toBe(1);
	} finally {
		await memory.close();
	}
});

it("waits for a slow destination to finish and preserves a large row across stream chunks", async () => {
	const original = setting("long", Array.from({ length: 30000 }, (_, i) => `照片🌐${i}`).join(""));
	await source.ctx.db.insertInto("setting").values(original).execute();
	const chunks: Buffer[] = [];
	const sink = new Writable({
		highWaterMark: 1,
		write(data, _encoding, done) {
			chunks.push(data);
			setImmediate(done);
		},
		final(done) {
			setImmediate(done);
		},
	});
	await writeBackup(source.ctx, sink, options);
	expect(sink.writableFinished).toBe(true);
	await writeFile(path, Buffer.concat(chunks));
	await restoreBackup(target.ctx, path, options);
	expect(
		await target.ctx.db
			.selectFrom("setting")
			.selectAll()
			.where("key", "=", "long")
			.executeTakeFirstOrThrow(),
	).toEqual(original);
});

it.each(["legacy", "current"])(
	"restores %s merge history before classifying unmarked tags",
	async (era) => {
		const add = async (latin: string, tags: string[]) =>
			(
				await savePerson(
					source.ctx,
					null,
					{
						edit: person(
							{ latin },
							{ tags: tags.map((name) => ({ name, category: "custom", source: "user" })) },
						),
						baseUpdatedAt: null,
					},
					"owner",
				)
			).id;
		const keeper = await add("Keeper", []);
		const merged = await add("Source", ["Partner"]);
		await mergePeople(source.ctx, keeper, merged, "owner");
		if (era === "legacy") await legacyMergeRecord(source.ctx.db, merged);
		// The same rows can mean an older copy or a tag the owner added back.
		await source.ctx.db
			.updateTable("person_tag")
			.set({
				copied_by_merge: null,
				created_at: new Date(source.ctx.now().getTime() - 86_400_000).toISOString(),
			})
			.execute();
		await save();
		await restoreBackup(target.ctx, path, options);
		expect(await undoMergePeople(target.ctx, merged, "owner")).toEqual({ keptId: keeper });
		const links = await target.ctx.db
			.selectFrom("person_tag")
			.select("person_id")
			.where("person_id", "=", keeper)
			.execute();
		expect(links).toHaveLength(era === "legacy" ? 0 : 1);
	},
);

it("restores provenance for copied tags and face rejections so undo removes only the copies", async () => {
	await seed();
	const { db } = source.ctx;
	const { person_id: a } = await db
		.selectFrom("person_tag")
		.select("person_id")
		.executeTakeFirstOrThrow();
	const { person_id: b } = await db
		.selectFrom("face_rejection")
		.select("person_id")
		.executeTakeFirstOrThrow();
	await db.updateTable("face_rejection").set({ person_id: a }).execute();
	const { mergeId } = await mergePeople(source.ctx, b, a, "owner");
	await save();
	await restoreBackup(target.ctx, path, options);
	const copies = async () =>
		Promise.all(
			(["person_tag", "face_rejection"] as const).map((table) =>
				target.ctx.db
					.selectFrom(table)
					.select("copied_by_merge")
					.where("person_id", "=", b)
					.execute(),
			),
		);
	expect(await copies()).toEqual([
		[{ copied_by_merge: mergeId }, { copied_by_merge: mergeId }],
		[{ copied_by_merge: mergeId }],
	]);
	await undoMergePeople(target.ctx, a, "owner", mergeId);
	expect(await copies()).toEqual([[], []]);
});

it("restores all contacts and reports the names of every conflicting profile without choosing one", async () => {
	const ids: string[] = [];
	for (const latin of ["Self Example", "Other Example", "Third Example"]) {
		const saved = await savePerson(
			source.ctx,
			null,
			{ edit: person({ latin }, { note: `${latin} note` }), baseUpdatedAt: null },
			"owner",
		);
		ids.push(saved.id);
	}
	// On the released version, undoing a merge of the self profile after another
	// contact became self leaves two active self profiles. Such installations exist today.
	await source.ctx.db
		.updateTable("person")
		.set({ is_self: 1 })
		.where("id", "in", ids.slice(0, 2))
		.execute();
	await save();
	// The backup is the only copy after a disk loss, and the only way to move to Supabase.
	const report = await restoreBackup(target.ctx, path, options);
	expect(report.clearedProfiles).toEqual(["Self Example", "Other Example"]);
	const restored = await target.ctx.db
		.selectFrom("person")
		.select(["id", "is_self"])
		.orderBy("id")
		.execute();
	expect(restored.map((row) => row.id)).toEqual([...ids].sort());
	expect(restored.filter((row) => row.is_self === 1).length).toBe(0);
});
