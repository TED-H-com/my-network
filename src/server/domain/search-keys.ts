import type { Db, Queryable } from "../db/schema.ts";
import { batches, byId, rebuildSearchKeys, SEARCH_KEY_VERSION } from "../db/search-fold.ts";
import { startupTransaction } from "../db/util.ts";
import type { Logger } from "../log.ts";
import { cardSearchText } from "./card-search.ts";
import { organizationSearchText } from "./organizations.ts";
import { personSearchRows } from "./people-read.ts";
import { defaultRegion } from "./settings.ts";

const marker = "searchKeyVersion";
const version = JSON.stringify(SEARCH_KEY_VERSION);

export async function searchKeysCurrent(db: Queryable): Promise<boolean> {
	const row = await db
		.selectFrom("setting")
		.select("value_json")
		.where("key", "=", marker)
		.executeTakeFirst();
	return row?.value_json === version;
}

async function rebuildCardKeys(tx: Queryable) {
	const region = await defaultRegion(tx);
	let count = 0;
	// Each draft can occupy several MiB. Keep fewer in memory than for people.
	for await (const ids of batches(tx, "card", 20)) {
		const rows = await tx
			.selectFrom("card")
			.select(["id", "draft_json", "occasion", "introducer_text", "note", "search_text"])
			.where("id", "in", ids)
			.execute();
		count += rows.length;
		const stale = rows.flatMap((row) => {
			const search_text = cardSearchText(row, region);
			return row.search_text === search_text ? [] : [{ id: row.id, search_text }];
		});
		if (!stale.length) continue;
		await tx
			.updateTable("card")
			.set({ search_text: byId(stale, (row) => row.search_text) })
			.where(
				"id",
				"in",
				stale.map((row) => row.id),
			)
			.execute();
	}
	return count;
}

/** Always recompute on restore, even if the archive claims the keys are current. */
export async function refreshSearchKeys(tx: Queryable, now: () => Date): Promise<number> {
	const count =
		(await rebuildSearchKeys(tx, { organizationSearchText, personSearchRows })) +
		(await rebuildCardKeys(tx));
	const values = { value_json: version, updated_at: now().toISOString() };
	// Preserve the timestamp of an unchanged version across backup round trips.
	await tx
		.insertInto("setting")
		.values({ key: marker, ...values })
		.onConflict((conflict) =>
			conflict.column("key").doUpdateSet(values).where("setting.value_json", "!=", version),
		)
		.execute();
	return count;
}

export async function ensureSearchKeys(db: Db, now: () => Date, log: Logger) {
	if (await searchKeysCurrent(db)) return;
	const start = performance.now();
	const count = await startupTransaction(db, async (tx) => {
		if (await searchKeysCurrent(tx)) return null;
		return refreshSearchKeys(tx, now);
	});
	if (count !== null) {
		log.info("Rebuilt search keys", {
			version: SEARCH_KEY_VERSION,
			count,
			elapsedMs: Math.round(performance.now() - start),
		});
	}
}
