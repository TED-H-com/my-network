import { type NameGroup, nameGroupKey, type PersonList } from "../../shared/api.ts";
import { badRequest } from "../../shared/errors.ts";
import { strokeCount } from "./strokes.ts";

type Named = { id: string; name_local: string; name_latin: string };
export type Prefer = "local" | "latin";

function filingName(row: Named, prefer: Prefer): string {
	return prefer === "local" ? row.name_local || row.name_latin : row.name_latin || row.name_local;
}

export function nameOrder(prefer: Prefer) {
	const collator = new Intl.Collator(prefer === "local" ? "zh-TW" : "en", {
		numeric: true,
		sensitivity: "base",
	});
	return (a: Named, b: Named) =>
		collator.compare(filingName(a, prefer), filingName(b, prefer)) || (a.id < b.id ? -1 : 1);
}

// These Latin letters have no ASCII base in their compatibility decomposition.
const folds: Record<string, string> = {
	Ø: "O",
	Ł: "L",
	Đ: "D",
	Ð: "D",
	Æ: "A",
	Œ: "O",
	Þ: "T",
	Ħ: "H",
	Ŧ: "T",
	Ŋ: "N",
	ẞ: "S",
};

export function nameGroup(name: string): NameGroup {
	const point = name.codePointAt(0);
	if (point === undefined) return { kind: "other" };
	const count = strokeCount(point);
	if (count) return { kind: "strokes", count };
	const first = String.fromCodePoint(point);
	if (/^\p{Letter}$/u.test(first)) {
		const initial = first
			.normalize("NFKD")
			.replace(/\p{Mark}/gu, "")
			.toUpperCase();
		const letter = folds[initial] ?? initial.charAt(0);
		if (/^[A-Z]$/.test(letter)) return { kind: "letter", letter };
	}
	return { kind: "other" };
}

// Counts occupy 1..99. Letters follow in ASCII order, then the one remaining bucket.
function rank(group: NameGroup) {
	switch (group.kind) {
		case "strokes":
			return group.count;
		case "letter":
			return 100 + group.letter.charCodeAt(0);
		case "other":
			return 200;
	}
}

export type Grouped<T> = T & { group?: NameGroup };

export function groupedNames<T extends Named>(rows: T[], prefer: Prefer): Grouped<T>[] {
	const byName = nameOrder(prefer);
	return rows
		.map((row) => ({ ...row, group: nameGroup(filingName(row, prefer)) }))
		.sort((a, b) => rank(a.group) - rank(b.group) || byName(a, b));
}

export interface ListOptions {
	sort: string;
	limit: number;
	cursor?: string | undefined;
	from?: string | undefined;
}

/** Cursors are absolute offsets. A repeated from still has to identify a present group. */
export function listPage<T>(rows: Grouped<T>[], { sort, limit, cursor, from }: ListOptions) {
	const groups: PersonList["groups"] = sort === "name" ? [] : undefined;
	let start: number | undefined;
	if (groups) {
		for (const [index, { group }] of rows.entries()) {
			if (!group) continue;
			const key = nameGroupKey(group);
			const last = groups.at(-1);
			if (last?.key === key) {
				last.count++;
			} else {
				if (key === from) start = index;
				groups.push({ key, group, count: 1 });
			}
		}
	}
	if (from !== undefined && start === undefined) throw badRequest("Unknown group for this list");
	const offset = cursor === undefined ? (start ?? 0) : Number(cursor);
	const items = rows.slice(offset, offset + limit);
	const next = offset + items.length;
	return {
		items,
		groups,
		nextCursor: next < rows.length ? String(next) : null,
		total: rows.length,
	};
}
