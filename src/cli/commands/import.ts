import { readFile } from "node:fs/promises";
import { type Command, Option } from "commander";
import { applyImport, previewImport } from "../../server/domain/import.ts";
import { IMPORT_ENCODINGS, type ImportEncoding } from "../../server/import/types.ts";
import type { ImportedPerson, ImportPreview } from "../../shared/api.ts";
import { AppError } from "../../shared/errors.ts";
import { dataOption, type Installation, out, withRuntime } from "../common.ts";

type Options = Installation & {
	encoding?: ImportEncoding;
	apply?: boolean;
	duplicates: "skip" | "new";
};

function both(value: { local: string; latin: string }) {
	return [value.local, value.latin].filter(Boolean).join(" / ");
}

export function formatCreated({ position, personId }: ImportedPerson) {
	return `  #${position} created ${personId ?? "deleted later"}`;
}

export function formatPreview(preview: ImportPreview) {
	const rows = [
		`Format: ${preview.format}`,
		`Encoding: ${preview.encoding}`,
		`Contacts: ${preview.contacts.length}`,
		`Unmapped columns: ${preview.unmappedColumns.join(", ") || "none"}`,
		`Skipped items: ${preview.contacts.reduce((sum, c) => sum + c.skipped.length, 0)}`,
	];
	for (const contact of preview.contacts) {
		const { position, summary, candidates, duplicatePosition, skipped } = contact;
		if (!candidates.length && duplicatePosition === null && !skipped.length) continue;
		rows.push(`#${position} ${both(summary.name) || summary.email || summary.phone}`);
		for (const item of skipped) rows.push(`  Skipped: ${item}`);
		if (duplicatePosition !== null)
			rows.push(`  Possible duplicate of #${duplicatePosition} in this file`);
		for (const candidate of candidates) {
			const org = candidate.headline ? both(candidate.headline.organization) : "";
			rows.push(
				`  Possible match: ${candidate.displayName}${org ? ` — ${org}` : ""} (${candidate.reasons.join(", ").replaceAll("_", " ")})`,
			);
		}
	}
	return rows.join("\n");
}

export function importCommand(program: Command) {
	program
		.command("import <file>")
		.description("preview a CSV or vCard file, or add contacts without merging")
		.addOption(dataOption())
		.addOption(
			new Option("--encoding <label>", "override automatic decoding").choices(IMPORT_ENCODINGS),
		)
		.option("--apply", "save new contacts after preview")
		.addOption(
			new Option(
				"--duplicates <action>",
				"skip matches in the address book or create separate people",
			)
				.choices(["skip", "new"])
				.default("skip"),
		)
		.action(async (file: string, options: Options) => {
			const bytes = await readFile(file);
			await withRuntime(options, async (ctx) => {
				const { encoding } = options;
				const preview = await previewImport(ctx, bytes, { encoding });
				out(formatPreview(preview));
				if (!options.apply) {
					out("Preview only. Use --apply to save contacts.");
					return;
				}
				if (preview.contacts.some((c) => c.counts.photo)) await ctx.faceModels.load();
				const report = await applyImport(
					ctx,
					bytes,
					{
						encoding,
						fileSha256: preview.fileSha256,
						decisions: preview.contacts.map((c) => ({
							position: c.position,
							action: c.candidates.length ? options.duplicates : "new",
						})),
					},
					"owner",
				);
				out(
					`Created: ${report.created.length}, merged: ${report.merged.length}, skipped: ${report.skipped.length}, failed: ${report.failed.length}`,
				);
				for (const row of report.created) out(formatCreated(row));
				if (report.skipped.length)
					out(
						`Skipped positions: ${report.skipped.join(", ")}. Open the file in the web app to review matches.`,
					);
				for (const failure of report.failed)
					out(`  #${failure.position} failed: ${failure.message}`);
				if (report.failed.length)
					throw new AppError(
						"bad_request",
						"Some contacts or photos could not be imported. See the report above.",
					);
			});
		});
}
