import type { InsertObject } from "kysely";
import { AppError } from "../../shared/errors.ts";
import { findBlob } from "../blobs/blobs.ts";
import type { AppContext } from "../context.ts";
import { type DatabaseHandle, migrateToLatest } from "../db/connect.ts";
import type { Database, Queryable, Tx } from "../db/schema.ts";
import { refreshSearchKeys } from "../domain/search-keys.ts";
import {
	type BackupSource,
	checkCancelled,
	type RestoreOptions,
	type RestoreReport,
} from "./format.ts";
import { type Archive, openVerifiedBackup, pictureMime, readBlob, tableRows } from "./read.ts";
import { type ArchiveTable, currentTables, historicalTables, needsUpgrade } from "./schema.ts";
import { BACKUP_TABLES, type TableName } from "./tables.ts";
import { tablePages } from "./write.ts";

type RestoreTarget = BackupSource & Pick<AppContext, "dialect" | "withStaging" | "now">;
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
	rows: (table: ArchiveTable) => Rows,
) {
	await target.db.transaction().execute(async (tx) => {
		// Blob uploads can take time. Recheck inside the transaction and never
		// issue a blanket delete against a contact table, even when empty.
		await requireEmpty(tx, options.signal);
		const reconcileSettings = await options.prepareSettings?.(tx);
		for (const { name } of BACKUP_TABLES.toReversed()) {
			checkCancelled(options.signal);
			if (!contacts.includes(name) && !options.keepExisting?.includes(name)) {
				await tx.deleteFrom(name).execute();
			}
		}
		for (const table of currentTables) {
			report.rows[table.name] = await insertTable(tx, rows(table), table, options);
		}
		await reconcileSettings?.();
		checkCancelled(options.signal);
		await refreshSearchKeys(tx, target.now);
		checkCancelled(options.signal);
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
	const written: string[] = [];
	try {
		for (const [key, entry] of archive.blobs) {
			checkCancelled(options.signal);
			if (await target.blobs.exists(key)) {
				report.blobsSkipped++;
				continue;
			}
			// Verification compared this size with the actual bytes and enforced the limit.
			const bytes = Buffer.alloc(entry.size);
			await readBlob(archive, key, entry, bytes);
			checkCancelled(options.signal);
			await target.blobs.put(key, bytes, pictureMime(archive.mime.get(key)));
			written.push(key);
			report.blobsWritten++;
		}
		if (stage) {
			// Read in a transaction for exact floating-point values on Supabase poolers.
			await stage.db
				.transaction()
				.execute((tx) =>
					applyRows(target, options, report, (table) => stagedRows(tx, table, options.signal)),
				);
		} else {
			await applyRows(target, options, report, (table) => tableRows(archive, table));
		}
		return report;
	} catch (error) {
		for (const key of written) {
			if (!(await findBlob(target.db, key))) await target.blobs.delete(key);
		}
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
			? await openVerifiedBackup(input, options.signal, target.dialect)
			: { ...input, signal: options.signal };
	try {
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
