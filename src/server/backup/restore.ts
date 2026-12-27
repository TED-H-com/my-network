import type { InsertObject } from "kysely";
import { joinBilingual } from "../../shared/bilingual.ts";
import { AppError } from "../../shared/errors.ts";
import { blobTransaction } from "../blobs/blobs.ts";
import type { AppContext } from "../context.ts";
import { type DatabaseHandle, migrateToLatest } from "../db/connect.ts";
import type { Database, Queryable, Tx } from "../db/schema.ts";
import { chunk } from "../db/util.ts";
import { refreshSearchKeys } from "../domain/search-keys.ts";
import { checkCancelled, type RestoreOptions, type RestoreReport } from "./format.ts";
import {
	type Archive,
	checkExpandedSize,
	openVerifiedBackup,
	pictureMime,
	readBlob,
	tableRows,
} from "./read.ts";
import { type ArchiveTable, currentTables, historicalTables, needsUpgrade } from "./schema.ts";
import { BACKUP_TABLES, type TableName } from "./tables.ts";
import { tablePages } from "./write.ts";

type RestoreTarget = Pick<
	AppContext,
	"config" | "db" | "blobs" | "dialect" | "withStaging" | "now"
>;
type Rows = AsyncIterable<Record<string, unknown>>;

const contacts: readonly TableName[] = ["person", "organization", "card", "person_photo", "face"];

export async function requireEmpty(db: Queryable, signal?: AbortSignal) {
	for (const table of contacts) {
		checkCancelled(signal);
		if (await db.selectFrom(table).select("id").limit(1).executeTakeFirst()) {
			throw new AppError(
				"conflict",
				"Contact data already exists. Restore into a new installation.",
			);
		}
	}
}

async function insertTable(
	tx: Tx,
	rows: Rows,
	table: ArchiveTable,
	options: Pick<RestoreOptions, "skipRow" | "keepExisting"> & { signal?: AbortSignal | undefined },
): Promise<number> {
	const limit = Math.floor(899 / table.columns.length);
	const batch: Record<string, unknown>[] = [];
	let inserted = 0;
	async function flush() {
		checkCancelled(options.signal);
		// The runtime table and columns have been checked against the schema for this version.
		let query = tx.insertInto(table.name).values(batch as InsertObject<Database, TableName>[]);
		if (options.keepExisting?.includes(table.name)) {
			query = query.onConflict((conflict) => conflict.columns(table.primaryKey).doNothing());
		}
		const result = await query.executeTakeFirstOrThrow();
		inserted += Number(result.numInsertedOrUpdatedRows);
		batch.length = 0;
	}
	for await (const row of rows) {
		if (options.skipRow?.(table.name, row)) continue;
		batch.push(row);
		if (batch.length >= limit) await flush();
	}
	if (batch.length) await flush();
	return inserted;
}

async function* stagedRows(tx: Tx, table: ArchiveTable, signal?: AbortSignal) {
	for await (const page of tablePages(tx, table, signal)) yield* page;
}

async function applyRows(
	target: RestoreTarget,
	options: RestoreOptions,
	report: RestoreReport,
	archive: Archive,
	ensurePictures: () => Promise<void>,
	rows: (table: ArchiveTable) => Rows,
) {
	await blobTransaction(target, async (tx) => {
		// Blob uploads can take time. Recheck inside the transaction and never
		// issue a blanket delete against a contact table, even when empty.
		await requireEmpty(tx, options.signal);
		await tx.deleteFrom("google_import").execute();
		const reconcileSettings = await options.prepareSettings?.(tx);
		for (const { name } of BACKUP_TABLES.toReversed()) {
			checkCancelled(options.signal);
			if (contacts.includes(name) || options.keepExisting?.includes(name)) continue;
			if (name === "blob") {
				// Other keys may belong to an upload between saveBlob and its card insert.
				for (const keys of chunk([...archive.mime.keys()])) {
					await tx.deleteFrom("blob").where("sha256", "in", keys).execute();
				}
			} else {
				await tx.deleteFrom(name).execute();
			}
		}
		for (const table of currentTables) {
			report.rows[table.name] = await insertTable(tx, rows(table), table, options);
		}
		const profiles = await tx
			.selectFrom("person")
			.select(["id", "name_local", "name_latin", "nickname"])
			.where("status", "!=", "merged")
			.where("is_self", "=", 1)
			.orderBy("id")
			.execute();
		if (profiles.length > 1) {
			// Old undo could leave multiple profiles. Only the owner can identify the right one.
			report.clearedProfiles = profiles.map(
				(row) =>
					joinBilingual({ local: row.name_local, latin: row.name_latin }) || row.nickname || row.id,
			);
			await tx
				.updateTable("person")
				.set({ is_self: 0 })
				.where("status", "!=", "merged")
				.where("is_self", "=", 1)
				.execute();
		}
		// A sweep or another restore's cleanup may have removed a picture since the
		// upload pass. The transaction now excludes both until the references commit.
		await ensurePictures();
		await reconcileSettings?.();
		checkCancelled(options.signal);
		await refreshSearchKeys(tx, target.now);
		checkCancelled(options.signal);
	});
}

/**
 * A failed restore has bytes but no row to lock. Reserve the absent key first:
 * even standalone Postgres upserts (which skip the advisory lock) must wait on
 * the unique constraint. Never remove a key that another writer already owns.
 */
async function discardUpload(target: RestoreTarget, key: string, size: number, mime: string) {
	await blobTransaction(target, async (tx) => {
		const claim = await tx
			.insertInto("blob")
			.values({
				sha256: key,
				size,
				mime,
				width: null,
				height: null,
				created_at: target.now().toISOString(),
			})
			.onConflict((conflict) => conflict.column("sha256").doNothing())
			.executeTakeFirst();
		if (claim.numInsertedOrUpdatedRows !== 1n) return;
		await target.blobs.delete(key);
		await tx.deleteFrom("blob").where("sha256", "=", key).execute();
	});
}

async function replay(
	target: RestoreTarget,
	archive: Archive,
	options: RestoreOptions,
	report: RestoreReport,
	stage?: DatabaseHandle,
) {
	// Either restore path can fail during the final rebuild. Undo only new
	// uploads that no other request has since claimed.
	const written = new Map<string, { size: number; mime: string }>();
	async function uploadMissing() {
		if (!archive.blobs.size) return;
		// List in pages so rechecking under the writer lock does not cost a remote
		// round trip per picture. Only the missing pictures need their bytes read.
		const missing = new Map(archive.blobs);
		for await (const key of target.blobs.list()) {
			checkCancelled(options.signal);
			missing.delete(key);
			if (!missing.size) break;
		}
		for (const [key, entry] of missing) {
			checkCancelled(options.signal);
			// Verification compared this size with the actual bytes and enforced the limit.
			const bytes = Buffer.alloc(entry.size);
			await readBlob(archive, key, entry, bytes);
			checkCancelled(options.signal);
			const mime = pictureMime(archive.mime.get(key));
			await target.blobs.put(key, bytes, mime);
			written.set(key, { size: entry.size, mime });
		}
	}
	try {
		await uploadMissing();
		const apply = (rows: (table: ArchiveTable) => Rows) =>
			applyRows(target, options, report, archive, uploadMissing, rows);
		if (stage) {
			// Read in a transaction for exact floating-point values on Supabase poolers.
			await stage.withSnapshot((tx) => apply((table) => stagedRows(tx, table, options.signal)));
		} else {
			await apply((table) => tableRows(archive, table));
		}
		report.blobsWritten = written.size;
		report.blobsSkipped = archive.blobs.size - written.size;
		return report;
	} catch (error) {
		for (const [key, { size, mime }] of written) await discardUpload(target, key, size, mime);
		throw error;
	}
}

export async function restoreBackup(
	target: RestoreTarget,
	input: string | Archive,
	options: RestoreOptions,
): Promise<RestoreReport> {
	const archive =
		typeof input === "string"
			? await openVerifiedBackup(
					input,
					options.signal,
					target.dialect,
					target.config.maxRestoreBytes,
				)
			: { ...input, signal: options.signal };
	try {
		// A verified descriptor can come from an installation with a larger limit.
		checkExpandedSize(archive.expandedBytes, target.config.maxRestoreBytes);
		const { manifest } = archive;
		const upgrade = needsUpgrade(manifest.schemaVersion, options.schemaVersion, target.dialect);
		const report: RestoreReport = { manifest, rows: {}, blobsWritten: 0, blobsSkipped: 0 };
		// An inspected archive may be reused. Check all types before the first upload.
		for (const mime of archive.mime.values()) pictureMime(mime);
		for (const key of archive.blobs.keys()) {
			if (!archive.mime.has(key)) throw new AppError("bad_request", "Missing backup picture type");
		}
		await requireEmpty(target.db, options.signal);
		if (!upgrade) return await replay(target, archive, options, report);
		return await target.withStaging(async (stage) => {
			const tables = await historicalTables(stage, manifest);
			// The migrations must see the original rows, before any installation-specific
			// filtering, token handling or settings reconciliation.
			await stage.db.transaction().execute(async (tx) => {
				for (const table of tables) {
					checkCancelled(options.signal);
					await insertTable(tx, tableRows(archive, table), table, { signal: options.signal });
				}
			});
			checkCancelled(options.signal);
			await migrateToLatest(stage);
			checkCancelled(options.signal);
			return replay(target, archive, options, report, stage);
		});
	} catch (error) {
		checkCancelled(options.signal);
		if (error instanceof AppError) throw error;
		throw new AppError("internal", "Could not restore backup", { cause: error });
	} finally {
		if (typeof input === "string") archive.zip.close();
	}
}
