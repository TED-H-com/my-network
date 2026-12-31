import {
	IMPORT_ORGANIZATION_LIMIT,
	type ImportDecision,
	type ImportPreview,
} from "../../../shared/api.ts";

export type Incoming = ImportPreview["contacts"][number];
export function needsDecision(row: Incoming) {
	return row.candidates.length > 0 || row.duplicatePosition !== null;
}

export function decision(row: Incoming, value?: string): ImportDecision {
	const position = row.position;
	if (value === undefined) value = needsDecision(row) ? "skip" : "new";
	if (value === "new") return { position, action: "new" };
	const match = row.candidates.find((c) => value === c.personId);
	return match
		? { position, action: "merge", personId: match.personId }
		: { position, action: "skip" };
}

export type Match = Incoming["summary"]["roles"][number]["organizationMatch"];
export type Selections = Record<number, Match>;

export function importDecision(
	row: Incoming,
	value?: string,
	selections?: Selections,
): ImportDecision {
	const action = decision(row, value);
	// Oversized contacts go through normal per-contact validation on the server.
	if (
		action.action === "skip" ||
		!selections ||
		row.summary.roles.length > IMPORT_ORGANIZATION_LIMIT
	)
		return action;
	const organizationIds: (string | null)[] = [];
	for (const [index, role] of row.summary.roles.entries()) {
		const id = selections[index]?.id;
		if (!id || id === role.organizationMatch?.id) continue;
		while (organizationIds.length < index) organizationIds.push(null);
		organizationIds.push(id);
	}
	return organizationIds.length ? { ...action, organizationIds } : action;
}
