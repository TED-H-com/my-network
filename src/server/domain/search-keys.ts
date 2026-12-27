import type { Db, Queryable } from "../db/schema.ts";
import { rebuildSearchKeys, SEARCH_KEY_VERSION } from "../db/search-fold.ts";
import { startupTransaction } from "../db/util.ts";
import type { Logger } from "../log.ts";
import { organizationSearchText } from "./organizations.ts";
import { personSearchRows } from "./people-read.ts";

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

/** Always recompute on restore, even if the archive claims the keys are current. */
export async function refreshSearchKeys(tx: Queryable, now: () => Date): Promise<number> {
	const count = await rebuildSearchKeys(tx, { organizationSearchText, personSearchRows });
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
