import type { AppContext } from "../../src/server/context.ts";
import { getDuplicateScan, startDuplicateScan } from "../../src/server/domain/duplicate-scan.ts";
import { createCardWork } from "../../src/server/domain/pipeline.ts";

export async function runDuplicateScan(ctx: AppContext) {
	const { id } = await startDuplicateScan(ctx);
	const work = createCardWork(ctx);
	try {
		await work.idle();
		return await getDuplicateScan(ctx.db, id);
	} finally {
		await work.stop();
	}
}
