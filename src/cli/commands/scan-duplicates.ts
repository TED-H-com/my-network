import { setTimeout as delay } from "node:timers/promises";
import type { Command } from "commander";
import {
	duplicateScanHandlers,
	getDuplicateScan,
	startDuplicateScan,
} from "../../server/domain/duplicate-scan.ts";
import { createJobWorker } from "../../server/jobs/worker.ts";
import type { DuplicateScan } from "../../shared/api.ts";
import { AppError } from "../../shared/errors.ts";
import { dataOption, type Installation, out, withRuntime } from "../common.ts";

export function scanDuplicatesCommand(program: Command) {
	program
		.command("scan-duplicates")
		.description("scan active contacts for duplicates and open questions in Review")
		.addOption(dataOption())
		.action(async (options: Installation) => {
			await withRuntime(options, async (ctx) => {
				const { id } = await startDuplicateScan(ctx);
				// A standalone CLI can run its own scan. If the server already claimed it,
				// follow the same job in the database across process boundaries.
				const worker = createJobWorker(ctx, duplicateScanHandlers(ctx));
				let last = "";
				const report = ({ scanned, total, opened }: DuplicateScan) => {
					const line = `Scanned ${scanned}/${total} contacts · New questions: ${opened}`;
					if (line !== last) out(line);
					last = line;
				};
				const unsubscribe = ctx.events.subscribe((event) => {
					if (event.type === "duplicateScan" && event.id === id) report(event);
				});
				try {
					for (;;) {
						await worker.idle();
						const scan = await getDuplicateScan(ctx.db, id);
						report(scan);
						if (scan.state === "done") {
							out(`Duplicate scan complete. Finished at ${scan.finishedAt}`);
							return;
						}
						if (scan.state === "failed") throw new AppError("internal", "Duplicate scan failed");
						if (scan.state === "cancelled")
							throw new AppError("conflict", "Duplicate scan cancelled");
						await delay(500);
					}
				} finally {
					unsubscribe();
					await worker.stop();
				}
			});
		});
}
