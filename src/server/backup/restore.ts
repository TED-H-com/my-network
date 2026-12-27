import type { InsertObject } from "kysely";
import { AppError } from "../../shared/errors.ts";
import type { Database, Queryable, Tx } from "../db/schema.ts";
import { rebuildSearchKeys } from "../db/search-fold.ts";
import {
	type BackupSource,
	checkCancelled,
	type RestoreOptions,
	type RestoreReport,
} from "./format.ts";
import { type Archive, openVerifiedBackup, pictureMime, readBlob, tableRows } from "./read.ts";
import { BACKUP_COLUMNS, BACKUP_TABLES, type Table, type TableName } from "./tables.ts";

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
	archive: Archive,
	table: Table,
	options: RestoreOptions,
): Promise<number> {
	const limit = Math.floor(899 / BACKUP_COLUMNS[table.name].length);
	const batch: Record<string, unknown>[] = [];
	let inserted = 0;
	async function flush() {
		checkCancelled(options.signal);
		// The runtime table and columns have been checked against BACKUP_TABLES and BACKUP_COLUMNS.
		let query = tx.insertInto(table.name).values(batch as InsertObject<Database, TableName>[]);
		if (options.keepExisting?.includes(table.name)) {
			query = query.onConflict((conflict) => conflict.columns(table.primaryKey).doNothing());
		}
		const result = await query.executeTakeFirstOrThrow();
		inserted += Number(result.numInsertedOrUpdatedRows);
		batch.length = 0;
	}
	for await (const row of tableRows(archive, table)) {
		if (options.skipRow?.(table.name, row)) continue;
		batch.push(row);
		if (batch.length >= limit) await flush();
	}
	if (batch.length) await flush();
	return inserted;
}

export async function restoreBackup(
	target: BackupSource,
	input: string | Archive,
	options: RestoreOptions,
): Promise<RestoreReport> {
	const archive =
		typeof input === "string"
			? await openVerifiedBackup(input, options.signal)
			: { ...input, signal: options.signal };
	try {
		const { manifest } = archive;
		const beforeLedger =
			manifest.schemaVersion === "0001_initial" && options.schemaVersion === "0002_ai_usage";
		const beforeFold =
			options.schemaVersion === "0003_search_fold" &&
			["0001_initial", "0002_ai_usage"].includes(manifest.schemaVersion);
		if (manifest.schemaVersion !== options.schemaVersion && !beforeLedger && !beforeFold) {
			throw new AppError(
				"conflict",
				`Backup schema ${manifest.schemaVersion} does not match installation schema ${options.schemaVersion}`,
			);
		}
		const report: RestoreReport = { manifest, rows: {}, blobsWritten: 0, blobsSkipped: 0 };
		// An inspected archive may be reused. Check all types before the first upload.
		for (const mime of archive.mime.values()) pictureMime(mime);
		for (const key of archive.blobs.keys()) {
			if (!archive.mime.has(key)) throw new AppError("bad_request", "Missing backup picture type");
		}
		await requireEmpty(target.db, options.signal);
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
			report.blobsWritten++;
		}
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
			for (const table of BACKUP_TABLES) {
				report.rows[table.name] = await insertTable(tx, archive, table, options);
			}
			if (beforeFold) await rebuildSearchKeys(tx);
			await reconcileSettings?.();
			checkCancelled(options.signal);
		});
		return report;
	} catch (error) {
		checkCancelled(options.signal);
		if (error instanceof AppError) throw error;
		throw new AppError("internal", "Could not restore backup", { cause: error });
	} finally {
		if (typeof input === "string") archive.zip.close();
	}
}
