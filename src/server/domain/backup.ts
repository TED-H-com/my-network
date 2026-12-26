import type { RestoreReport } from "../../shared/api.ts";
import { AppError } from "../../shared/errors.ts";
import { restoreBackup, verifyBackup, writeBackup } from "../backup/index.ts";
import type { AppContext } from "../context.ts";
import { buildMigrations } from "../db/migrations.ts";
import type { SqlDialect } from "../db/schema.ts";
import { decryptSecret } from "../secrets.ts";
import { appVersion } from "../version.ts";
import { sweepUnreferencedBlobs } from "./lifecycle.ts";
import { readSetting, writeSetting } from "./settings.ts";

export function schemaVersion(dialect: SqlDialect): string {
	const latest = Object.keys(buildMigrations(dialect)).sort().at(-1);
	if (!latest) throw new AppError("internal", "No database migrations found");
	return latest;
}

export async function writeInstallationBackup(
	ctx: AppContext,
	output: NodeJS.WritableStream,
	{ includePhotos = true, ...options }: { includePhotos?: boolean; signal?: AbortSignal } = {},
) {
	// A capture may have written files whose card rows are still pending.
	await sweepUnreferencedBlobs(ctx);
	return writeBackup(ctx, output, {
		appVersion: appVersion(),
		createdAt: ctx.now(),
		schemaVersion: schemaVersion(ctx.dialect),
		includeBlobs: includePhotos,
		...options,
	});
}

async function clearUnreadableKey(ctx: AppContext): Promise<boolean> {
	return ctx.db
		.transaction()
		.setIsolationLevel("serializable")
		.execute(async (tx) => {
			const ai = await readSetting(tx, "ai");
			if (ai.apiKeyEncrypted === null) return false;
			try {
				decryptSecret(ctx.masterKey, ai.apiKeyEncrypted);
				return false;
			} catch {
				await writeSetting(tx, ctx.now().toISOString(), "ai", { ...ai, apiKeyEncrypted: null });
				return true;
			}
		});
}

export async function restoreInstallationBackup(
	ctx: AppContext,
	zipPath: string,
	options: { signal?: AbortSignal } = {},
): Promise<RestoreReport> {
	await verifyBackup(zipPath);
	const { manifest, rows, blobsWritten, blobsSkipped } = await restoreBackup(ctx, zipPath, {
		schemaVersion: schemaVersion(ctx.dialect),
		keepExisting: ["api_token"],
		...options,
	});
	const aiKeyCleared = await clearUnreadableKey(ctx);
	ctx.events.publish({ type: "system" });
	return {
		rows,
		blobsWritten,
		blobsSkipped,
		missingBlobs: manifest.missingBlobs.length,
		aiKeyCleared,
		createdAt: manifest.createdAt,
		appVersion: manifest.appVersion,
	};
}
