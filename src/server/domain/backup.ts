import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { RestoreReport } from "../../shared/api.ts";
import { readAuthSecret } from "../auth/secrets-store.ts";
import { type Archive, preflightBackup, restoreBackup, writeBackup } from "../backup/index.ts";
import type { AppContext } from "../context.ts";
import { schemaVersion } from "../db/connect.ts";
import type { Queryable } from "../db/schema.ts";
import { withWork } from "../jobs/maintenance.ts";
import { decryptSecret } from "../secrets.ts";
import { appVersion } from "../version.ts";
import { sweepUnreferencedBlobs } from "./lifecycle.ts";
import { disconnectedLine } from "./line.ts";
import { repairStoredPairs } from "./review-pairs.ts";
import { readSetting, storedLineSchema, writeSetting } from "./settings.ts";

export { schemaVersion };

type BackupOptions = { includePhotos?: boolean; signal?: AbortSignal };

async function backupOptions(ctx: AppContext, { includePhotos = true, ...options }: BackupOptions) {
	// A capture may have written files whose card rows are still pending.
	await sweepUnreferencedBlobs(ctx);
	return {
		appVersion: appVersion(),
		createdAt: ctx.now(),
		schemaVersion: schemaVersion(ctx.dialect),
		includeBlobs: includePhotos,
		...options,
	};
}

export async function preflightInstallationBackup(ctx: AppContext, options: BackupOptions) {
	await preflightBackup(ctx, await backupOptions(ctx, options));
}

export async function writeInstallationBackup(
	ctx: AppContext,
	output: NodeJS.WritableStream,
	options: BackupOptions = {},
) {
	return writeBackup(ctx, output, await backupOptions(ctx, options));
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

// Only the settings side of this pair travels in the ZIP. The local marker
// distinguishes installations even if they share a master key.
async function reconcileLine(ctx: AppContext, tx: Queryable) {
	const line = await readSetting(tx, "line");
	if (isDeepStrictEqual(line, storedLineSchema.parse({}))) return;
	const local = await readAuthSecret(tx, "line_installation", z.uuid());
	if (
		local &&
		local === line.installation &&
		(line.channelSecretEncrypted === null || readable(ctx, line.channelSecretEncrypted))
	)
		return;
	await writeSetting(tx, ctx.now().toISOString(), "line", {
		...disconnectedLine(line),
		version: randomUUID(),
		installation: null,
	});
}

export async function restoreInstallationBackup(
	ctx: AppContext,
	input: string | Archive | (() => Promise<{ archive: Archive; dispose(): Promise<void> }>),
	options: { signal?: AbortSignal } = {},
): Promise<RestoreReport> {
	return withWork(ctx.db, "restore", async () => {
		if (typeof input !== "function") return install(ctx, input, options);
		// Refuse before taking a one-use inspection or staging a direct upload.
		const file = await input();
		try {
			return await install(ctx, file.archive, options);
		} finally {
			await file.dispose();
		}
	});
}

async function install(
	ctx: AppContext,
	input: string | Archive,
	options: { signal?: AbortSignal },
) {
	let aiKeyCleared = false;
	let googleCredentialsCleared = false;
	const report = await restoreBackup(ctx, input, {
		schemaVersion: schemaVersion(ctx.dialect),
		keepExisting: ["api_token", "capture_key"],
		async prepareSettings(tx) {
			const googleLocal = await readSetting(tx, "googleAuth");
			const local = await readSetting(tx, "ai");
			return async () => {
				await tx.deleteFrom("auth_secret").where("key", "=", "google_state").execute();
				await reconcileLine(ctx, tx);
				const auth = await readSetting(tx, "googleAuth");
				const clientLost = auth.clientEncrypted !== null && !readable(ctx, auth.clientEncrypted);
				if (
					clientLost ||
					(auth.refreshEncrypted !== null && !readable(ctx, auth.refreshEncrypted))
				) {
					googleCredentialsCleared = true;
					// Keep a usable local client, but never send restored contacts to a different account automatically.
					await writeSetting(tx, ctx.now().toISOString(), "googleAuth", {
						clientEncrypted: clientLost
							? readable(ctx, googleLocal.clientEncrypted)
								? googleLocal.clientEncrypted
								: null
							: auth.clientEncrypted,
						refreshEncrypted: null,
						email: null,
						reconnect: true,
					});
				}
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
	const { manifest, rows, blobsWritten, blobsSkipped, clearedProfiles } = report;
	// An archive can hold duplicate questions from before a merge or a deletion. The restore has
	// committed, so their repair is a separate step that cannot undo it.
	await repairStoredPairs(ctx.db, ctx.now, ctx.log);
	ctx.events.publish({ type: "system" });
	return {
		...(clearedProfiles && { clearedProfiles }),
		rows,
		blobsWritten,
		blobsSkipped,
		missingBlobs: (rows.blob ?? 0) - blobsWritten - blobsSkipped,
		picturesIncluded: manifest.blobs.count > 0 || manifest.missingBlobs.length > 0,
		googleCredentialsCleared,
		aiKeyCleared,
		createdAt: manifest.createdAt,
		appVersion: manifest.appVersion,
	};
}
