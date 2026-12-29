import type { RestoreReport } from "../../shared/api.ts";
import { type Archive, restoreBackup, writeBackup } from "../backup/index.ts";
import type { AppContext } from "../context.ts";
import { schemaVersion } from "../db/connect.ts";
import { decryptSecret } from "../secrets.ts";
import { appVersion } from "../version.ts";
import { sweepUnreferencedBlobs } from "./lifecycle.ts";
import { repairStoredPairs } from "./review-pairs.ts";
import { readSetting, writeSetting } from "./settings.ts";

export { schemaVersion };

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
	let googleCredentialsCleared = false;
	const report = await restoreBackup(ctx, input, {
		schemaVersion: schemaVersion(ctx.dialect),
		keepExisting: ["api_token", "capture_key"],
		async prepareSettings(tx) {
			const googleLocal = await readSetting(tx, "googleAuth");
			const local = await readSetting(tx, "ai");
			return async () => {
				await tx.deleteFrom("auth_secret").where("key", "=", "google_state").execute();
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
