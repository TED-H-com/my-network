import type { Command } from "commander";
import { openVerifiedBackup, requireEmpty } from "../../server/backup/index.ts";
import {
	restoreInstallationBackup,
	schemaVersion,
	writeInstallationBackup,
} from "../../server/domain/backup.ts";
import { recoverWork, requireIdle } from "../../server/jobs/maintenance.ts";
import {
	config,
	confirm,
	dataOption,
	type Installation,
	out,
	warn,
	withRuntime,
} from "../common.ts";
import { withLock } from "../lock.ts";
import { type OutputOptions, outputOptions, writeOutput } from "../output.ts";

export function backupCommands(program: Command) {
	outputOptions(
		program
			.command("backup")
			.description("save the installation to a private ZIP archive")
			.addOption(dataOption())
			.option("--no-photos", "omit image files"),
		"my-network-backup.zip",
	).action(async (options: Installation & OutputOptions & { photos: boolean }) => {
		await withRuntime(options, async (ctx) => {
			await writeOutput(options, "my-network-backup.zip", async (stream) => {
				const manifest = await writeInstallationBackup(ctx, stream, {
					includePhotos: options.photos,
				});
				if (manifest.missingBlobs.length)
					warn(`Backup is missing ${manifest.missingBlobs.length} image files.`);
			});
		});
	});
	program
		.command("restore <file>")
		.description("inspect a ZIP backup and restore into an empty installation")
		.addOption(dataOption())
		.option("--yes", "skip confirmation")
		.action(async (file: string, options: Installation & { yes?: boolean }) => {
			await withLock(config(options), async () => {
				// Refuse before reading a large archive or asking anything.
				await withRuntime(
					options,
					async (ctx) => {
						await recoverWork(ctx.db);
						await requireIdle(ctx.db);
						await requireEmpty(ctx.db);
						const archive = await openVerifiedBackup(
							file,
							undefined,
							ctx.dialect,
							ctx.config.maxRestoreBytes,
						);
						try {
							const { manifest } = archive;
							const latest = schemaVersion(ctx.dialect);
							out(
								`Backup from ${manifest.createdAt}, app ${manifest.appVersion}, schema ${manifest.schemaVersion}`,
							);
							if (manifest.schemaVersion !== latest)
								out(
									`Restore will upgrade the database schema (${manifest.schemaVersion} → ${latest}).`,
								);
							out(manifest.tables.map((t) => `${t.name} ${t.rows}`).join(", "));
							out(
								`Image files: ${manifest.blobs.count} (${manifest.blobs.bytes} bytes), missing: ${manifest.missingBlobs.length}`,
							);
							if (
								!manifest.blobs.count &&
								!manifest.missingBlobs.length &&
								manifest.tables.some((t) => t.name === "blob" && t.rows > 0)
							) {
								out(
									"This archive contains image references only. The images were excluded from the backup.",
								);
							}
							if (!options.yes)
								await confirm("Restore this backup? Existing settings may be replaced.");
							const report = await restoreInstallationBackup(ctx, archive);
							out(
								`Restored ${report.rows.person ?? 0} people. Image files written: ${report.blobsWritten}, skipped: ${report.blobsSkipped}, missing: ${report.missingBlobs}.`,
							);
							if (!report.picturesIncluded)
								out("The backup held no pictures; cards show no images.");
							if (report.clearedProfiles)
								warn(
									`Multiple profiles were marked as yours. All marks were cleared. Edit your contact to mark it again. 多位聯絡人設為本人，已全部取消標記。請編輯自己的聯絡人，重新設為本人。 ${report.clearedProfiles.join(", ")}`,
								);
							if (report.googleCredentialsCleared)
								warn("Reconnect Google Contacts in Settings. 請在設定中重新連結 Google 聯絡人。");
							if (report.aiKeyCleared)
								warn("The saved AI key could not be read. Enter it again in Settings.");
						} finally {
							archive.zip.close();
						}
					},
					{ inspectSearchKeys: true },
				);
			});
		});
}
