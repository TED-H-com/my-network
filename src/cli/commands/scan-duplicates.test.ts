import { expect, it } from "vitest";
import { cliStorage, runCli } from "../../../test/helpers/cli.ts";
import { createTestRuntime } from "../../../test/helpers/runtime.ts";
import { getDuplicateScan, startDuplicateScan } from "../../server/domain/duplicate-scan.ts";
import { claimJob } from "../../server/jobs/queue.ts";
import { scanDuplicatesCommand } from "./scan-duplicates.ts";

it("reports a failed scan when the previous worker lost its final attempt", async ({
	onTestFinished,
}) => {
	const runtime = await createTestRuntime({}, { now: () => new Date("2026-01-01T00:00:00Z") });
	onTestFinished(() => runtime.dispose());
	const { ctx, dataDir } = runtime;
	const { id } = await startDuplicateScan(ctx);
	await ctx.db.updateTable("job").set({ max_attempts: 1 }).where("id", "=", id).execute();
	await claimJob(ctx, ctx.now().toISOString(), { workerId: "previous", leaseMs: 60000 });
	const { stdout } = await runCli(
		scanDuplicatesCommand,
		dataDir,
		["scan-duplicates"],
		cliStorage(dataDir),
		{ code: "internal", message: "Duplicate scan failed" },
	);
	expect(stdout).toEqual(["Scanned 0/0 contacts · New questions: 0"]);
	expect(await getDuplicateScan(ctx.db, id)).toMatchObject({ state: "failed" });
});
