import type { Queryable } from "../db/schema.ts";
import { chunk, groupBy } from "../db/util.ts";

/** Versions are ISO UTC milliseconds. Keep wall-clock time for logs and child rows. */
export function nextUpdatedAt(at: string, previous: string): string {
	return at > previous ? at : new Date(Date.parse(previous) + 1).toISOString();
}

/** Inside the writer transaction, advance each affected row from its own version. */
export async function advancePeople(db: Queryable, at: string, ids: readonly string[]) {
	for (const part of chunk([...new Set(ids)])) {
		const people = await db
			.selectFrom("person")
			.select(["id", "updated_at"])
			.where("id", "in", part)
			.execute();
		for (const [version, rows] of groupBy(people, (row) => nextUpdatedAt(at, row.updated_at))) {
			await db
				.updateTable("person")
				.set({ updated_at: version })
				.where(
					"id",
					"in",
					rows.map((row) => row.id),
				)
				.execute();
		}
	}
}
