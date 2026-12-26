import type { RestoreReport } from "../../shared/api.ts";
import { AppError } from "../../shared/errors.ts";
import { type Archive, restoreBackup, writeBackup } from "../backup/index.ts";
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

function readable(ctx: AppContext, encrypted: string | null) {
	if (encrypted === null) return false;
	try {
		decryptSecret(ctx.masterKey, encrypted);
		return true;
	} catch {
		return false;
	}
}

export async function restoreInstallationBackup(
	ctx: AppContext,
	input: string | Archive,
	options: { signal?: AbortSignal } = {},
): Promise<RestoreReport> {
	let aiKeyCleared = false;
	const { manifest, rows, blobsWritten, blobsSkipped } = await restoreBackup(ctx, input, {
		schemaVersion: schemaVersion(ctx.dialect),
		keepExisting: ["api_token"],
		async prepareSettings(tx) {
			const local = await readSetting(tx, "ai");
			return async () => {
				const incoming = await readSetting(tx, "ai");
				if (incoming.apiKeyEncrypted === null || readable(ctx, incoming.apiKeyEncrypted)) return;
				// A local credential must never be sent to a different provider or URL.
				const keep = readable(ctx, local.apiKeyEncrypted);
				const settings =
					keep && (incoming.provider !== local.provider || incoming.baseUrl !== local.baseUrl)
						? local
						: incoming;
				await writeSetting(tx, ctx.now().toISOString(), "ai", {
					...settings,
					apiKeyEncrypted: keep ? local.apiKeyEncrypted : null,
				});
				aiKeyCleared = !keep;
			};
		},
		...options,
	});
	ctx.events.publish({ type: "system" });
	return {
		rows,
		blobsWritten,
		blobsSkipped,
		missingBlobs: (rows.blob ?? 0) - blobsWritten - blobsSkipped,
		picturesIncluded: manifest.blobs.count > 0 || manifest.missingBlobs.length > 0,
		aiKeyCleared,
		createdAt: manifest.createdAt,
		appVersion: manifest.appVersion,
	};
}
