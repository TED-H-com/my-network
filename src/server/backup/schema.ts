import { AppError, badRequest } from "../../shared/errors.ts";
import { type DatabaseHandle, migrateTo, openSqlite, schemaVersion } from "../db/connect.ts";
import { buildMigrations } from "../db/migrations.ts";
import type { SqlDialect } from "../db/schema.ts";
import type { BackupManifest } from "./format.ts";
import { BACKUP_COLUMNS, BACKUP_TABLES, type Table } from "./tables.ts";

export interface ArchiveTable extends Table {
	columns: readonly string[];
}

export const currentTables: readonly ArchiveTable[] = BACKUP_TABLES.map((table) => ({
	...table,
	columns: BACKUP_COLUMNS[table.name],
}));

/** A higher migration number can be recognized even when its name is new to this build. */
export function needsUpgrade(
	backupSchema: string,
	installationSchema: string,
	dialect: SqlDialect,
) {
	if (backupSchema === installationSchema) return false;
	const versions = Object.keys(buildMigrations(dialect)).sort();
	const from = versions.indexOf(backupSchema);
	const to = versions.indexOf(installationSchema);
	if (from >= 0 && from < to) return true;
	const newer =
		Number(/^(\d+)_/.exec(backupSchema)?.[1]) > Number(installationSchema.split("_")[0]);
	throw new AppError(
		"conflict",
		newer
			? "This backup was made by a newer version of My Network. Update My Network first."
			: `Unknown backup or installation schema (${backupSchema} → ${installationSchema}).`,
		{
			details: {
				reason: newer ? "backup_newer" : "backup_unknown_schema",
				backupSchema,
				installationSchema,
			},
		},
	);
}

function checkTables(manifest: BackupManifest, tables: readonly ArchiveTable[]) {
	const names = new Set(manifest.tables.map(({ name }) => name));
	if (manifest.tables.length !== tables.length || tables.some(({ name }) => !names.has(name))) {
		throw badRequest("Unknown, duplicate or missing backup table");
	}
	return tables;
}

export async function historicalTables(stage: DatabaseHandle, manifest: BackupManifest) {
	await migrateTo(stage, manifest.schemaVersion);
	const metadata = await stage.db.introspection.getTables();
	const tables: ArchiveTable[] = [];
	for (const table of BACKUP_TABLES) {
		const entry = metadata.find(({ name }) => name === table.name);
		if (!entry) continue;
		tables.push({
			...table,
			columns: entry.columns.map((column) => column.name),
			binary: entry.columns
				.filter((column) => /^(blob|bytea)$/i.test(column.dataType))
				.map((column) => column.name),
		});
	}
	return checkTables(manifest, tables);
}

export async function inspectionTables(manifest: BackupManifest, dialect: SqlDialect) {
	if (!needsUpgrade(manifest.schemaVersion, schemaVersion(dialect), dialect))
		return checkTables(manifest, currentTables);
	// Inspection needs only the portable table definitions. No user rows go into
	// memory and no staging database is kept open while the owner decides.
	const empty = openSqlite(":memory:");
	try {
		return await historicalTables(empty, manifest);
	} finally {
		await empty.close();
	}
}
