import { chunk } from "../../src/server/db/util.ts";
import { createCard } from "../../src/server/domain/cards.ts";
import { newId } from "../../src/shared/ids.ts";
import { renderTestCard } from "./images.ts";
import type { TestRuntime } from "./runtime.ts";

/** Ready drafts for queue tests and benchmarks. No image processing or workers. */
export async function waitingDrafts({ ctx }: TestRuntime, count: number) {
	const { db } = ctx;
	const front = await renderTestCard({ lines: ["Quill Test 1", "quill1@example.test"] });
	const { id } = await createCard(ctx, { front }, "owner");
	const template = await db
		.updateTable("card")
		.set({ process_status: "ready", extraction_status: "skipped" })
		.where("id", "=", id)
		.returningAll()
		.executeTakeFirstOrThrow();
	const ids = Array.from({ length: count - 1 }, () => newId());
	for (const part of chunk(ids, 30))
		await db
			.insertInto("card")
			.values(part.map((id) => ({ ...template, id })))
			.execute();
	return [id, ...ids];
}
