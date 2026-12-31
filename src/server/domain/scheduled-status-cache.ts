import type { BigIntStats } from "node:fs";
import type { ScheduledStatus } from "../../shared/scheduled-backups.ts";
import type { AppContext } from "../context.ts";

type Entry = {
	key: string;
	// Only a completed check may record damage. I/O and restore-limit errors propagate.
	backup: ScheduledStatus["backups"][number] | undefined;
};

export function archiveKey(info: BigIntStats, sha256: string) {
	return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}:${sha256}`;
}

// Each runtime has its own directory, dialect and restore limit. Only validated
// monthly names enter its map and each directory scan drops vanished archives.
const caches = new WeakMap<AppContext, Map<string, Entry>>();
export function statusCache(ctx: AppContext) {
	let cache = caches.get(ctx);
	if (!cache) {
		cache = new Map();
		caches.set(ctx, cache);
	}
	return cache;
}
