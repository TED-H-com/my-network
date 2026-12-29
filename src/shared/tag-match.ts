import { matchKey } from "./bilingual.ts";
import type { Tag } from "./model.ts";

type NamedTag = Pick<Tag, "category" | "name">;

export function tagNameKey({ category, name }: NamedTag) {
	return `${category}\n${matchKey(name)}`;
}

function keepOldest<T extends Tag>(found: Map<string, T>, key: string, row: T) {
	const first = found.get(key);
	if (!first || row.id < first.id) found.set(key, row);
}

/**
 * Legacy spellings can share a key, and a restore can leave one spelling twice.
 * Prefer the exact spelling, then the oldest ID, whatever order the rows arrive in.
 */
export function tagLookup<T extends Tag>(rows: readonly T[]) {
	const byKey = new Map<string, T>();
	const exact = new Map<string, T>();
	for (const row of rows) {
		keepOldest(byKey, tagNameKey(row), row);
		keepOldest(exact, `${row.category}\n${row.name}`, row);
	}
	return (tag: NamedTag) =>
		exact.get(`${tag.category}\n${tag.name.trim()}`) ?? byKey.get(tagNameKey(tag));
}
