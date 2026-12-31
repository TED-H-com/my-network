import { type Command, Option } from "commander";
import {
	applyWallet,
	checkWalletRequest,
	type WalletStatus,
	walletStatus,
} from "../../server/import/wallet/apply.ts";
import {
	previewWallet,
	type WalletSource,
	walletPage,
} from "../../server/import/wallet/preview.ts";
import { withWork } from "../../server/jobs/maintenance.ts";
import { badRequest } from "../../shared/errors.ts";
import { dataOption, type Installation, out, withRuntime } from "../common.ts";

type Options = Installation & {
	data?: string;
	apply?: boolean;
	useCreationDate?: boolean;
	allCategories?: boolean;
	category: string[];
	longNotes?: "omit-background" | "skip";
};

function preview(file: WalletSource, page: Awaited<ReturnType<typeof walletPage>>) {
	const totals = { new: 0, draft: 0, undecided: 0 };
	out(JSON.stringify(page.summary));
	for (const { name, count } of file.categories) out(`Category ${JSON.stringify(name)} (${count})`);
	for (const { name, count } of file.notImported)
		out(`Field not imported ${JSON.stringify(name)} (${count})`);
	out(`Ignored entries: ${file.ignoredCount}`);
	for (const name of file.ignored) out(JSON.stringify(name));
	for (const row of page.rows) {
		if (row.suggested) totals[row.suggested]++;
		if (row.reason) out(`Blocked #${row.position} ${row.reason} ${JSON.stringify(row.problems)}`);
	}
	out(`Suggested: ${JSON.stringify(totals)}`);
	if (file.requiresNoteChoice)
		out("Choose --long-notes omit-background or --long-notes skip before importing.");
	out("Preview only. Use --apply to import.");
}

function report(status: WalletStatus) {
	out(JSON.stringify(status.counts));
	for (const { position } of status.waiting) out(`Waiting #${position}`);
	for (const { position } of status.undecided) out(`Undecided #${position}`);
	for (const { position, reason, step } of status.failed)
		out(
			`Failed #${position} ${reason} (${step}) ${step === "unsaved" ? "Nothing saved" : step === "draft" ? "Draft saved" : "Contact confirmed"}`,
		);
	if (status.counts.failed) process.exitCode = 1;
}

export function importWalletCommand(program: Command) {
	program
		.command("import-wallet <file>")
		.description("preview or import a 名片快手 ZIP or JSON backup")
		.addOption(dataOption())
		.option("--data <dir>", "data directory")
		.option("--use-creation-date", "use creation dates as received dates")
		.option("--all-categories", "use all categories as tags")
		.option(
			"--category <name>",
			"select a category as a tag (repeatable)",
			(name: string, list: string[]) => list.concat(name),
			[],
		)
		.addOption(
			new Option("--long-notes <choice>", "handle overflowing notes").choices([
				"omit-background",
				"skip",
			]),
		)
		.option("--apply", "import using current suggested decisions")
		.action(async (path: string, options: Options) => {
			await withRuntime(options.data ? { dataDir: options.data } : options, async (ctx) => {
				const signal = new AbortController().signal;
				const file = await previewWallet(
					ctx,
					path,
					path,
					{
						categories: options.allCategories ? "all" : new Set(options.category),
						useCreationDate: !!options.useCreationDate,
						longNotes:
							options.longNotes === "omit-background" ? "omitBackground" : options.longNotes,
					},
					signal,
				);
				try {
					if (!options.apply)
						return preview(file, await walletPage(ctx.db, file, 0, file.rows.length));
					if (file.requiresNoteChoice)
						throw badRequest(
							"Choose --long-notes omit-background or --long-notes skip before importing.",
						);
					const request = checkWalletRequest(file, { rest: "suggested", decisions: [] });
					const status = walletStatus(file.rows.length, "running");
					await withWork(ctx.db, "wallet", () =>
						applyWallet(ctx, file, request, "owner", signal, status),
					);
					report(status);
				} finally {
					file.close();
				}
			});
		});
}
