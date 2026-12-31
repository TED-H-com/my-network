import type { Queryable } from "../db/schema.ts";
import { inChunks } from "../db/util.ts";
import { readBaseline } from "./mapping.ts";

// Keep the root in the recursive row so overlapping groups work too.
// UNION visits each (root, person) just once, even in a damaged chain.
export async function mergedGroups(tx: Queryable, ids: string[]) {
	const rows = await inChunks(ids, (part) =>
		tx
			.withRecursive("members(root, id)", (qb) =>
				qb
					.selectFrom("person")
					.select(["id as root", "id"])
					.where("id", "in", part)
					.union(
						qb
							.selectFrom("members")
							.innerJoin("person", "person.merged_into", "members.id")
							.select(["members.root", "person.id"]),
					),
			)
			.selectFrom("members")
			.selectAll()
			.execute(),
	);
	const groups = new Map<string, string[]>();
	for (const { root, id } of rows) {
		const group = groups.get(root) ?? [];
		group.push(id);
		groups.set(root, group);
	}
	return groups;
}

function idsIn(contributors: unknown) {
	return Array.isArray(contributors)
		? contributors.filter((id): id is string => typeof id === "string")
		: [];
}

export function union(...lists: (string[] | undefined)[]) {
	return [...new Set(lists.flatMap((list) => list ?? []))].sort();
}

// Only a new link or question starts with a known empty history. Stamping
// an existing link cannot account for anyone sent before lists were kept.
export function stamp(
	json: string,
	group: string[] | undefined,
	origin: "existing" | "new" = "existing",
) {
	const saved = readBaseline(json);
	if (origin === "existing" && !Array.isArray(saved.contributors))
		saved.contributorsIncomplete = true;
	return JSON.stringify({ ...saved, contributors: union(idsIn(saved.contributors), group) });
}

// An inherited link can have a different owner by the time Google replies.
export async function linkedGroups(tx: Queryable, names: string[]) {
	const links = await inChunks(names, (part) =>
		tx
			.selectFrom("google_link")
			.select(["person_id", "resource_name"])
			.where("resource_name", "in", part)
			.execute(),
	);
	const groups = await mergedGroups(
		tx,
		links.map((link) => link.person_id),
	);
	return new Map(links.map((link) => [link.resource_name, groups.get(link.person_id)]));
}

// A merged question shows the extra link's Google copy under the keeper.
type Question = { personId: string; subjectKey: string; sourceId?: string };

export async function questionGroups(tx: Queryable, questions: Question[]) {
	const groups = await mergedGroups(
		tx,
		questions.map((q) => q.personId),
	);
	const links = await inChunks(
		questions.map((q) => q.sourceId ?? q.personId),
		(part) =>
			tx
				.selectFrom("google_link")
				.select(["person_id", "baseline_json"])
				.where("person_id", "in", part)
				.execute(),
	);
	const sources = new Map(
		links.map((row) => [row.person_id, idsIn(readBaseline(row.baseline_json).contributors)]),
	);
	return new Map(
		questions.map(({ personId, sourceId, subjectKey }) => [
			subjectKey,
			union(groups.get(personId), sources.get(sourceId ?? personId)),
		]),
	);
}

export async function questionGroup(tx: Queryable, question: Question) {
	return (await questionGroups(tx, [question])).get(question.subjectKey);
}
