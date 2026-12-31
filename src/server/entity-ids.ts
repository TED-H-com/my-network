import type { ExportQuery, PeopleQuery } from "../shared/api.ts";
import { AppError, notFound } from "../shared/errors.ts";
import { isId } from "../shared/ids.ts";

type Entity =
	| "Person"
	| "Organisation"
	| "Tag"
	| "Research"
	| "Card"
	| "Comparison"
	| "Photo"
	| "Face"
	| "Review item"
	| "Job"
	| "Import job"
	| "Identity"
	| "API token";

/** Check the original string before SQL can strip NULs or a write can record it in JSON. */
export function requireId(id: string, entity: Entity): string {
	if (!isId(id))
		throw notFound(entity, entity === "Identity" || entity === "API token" ? id : undefined);
	return id;
}

export function identityParams(params: { id: string; identityId: string }) {
	return {
		id: requireId(params.id, "Person"),
		identityId: requireId(params.identityId, "Identity"),
	};
}

export function mergePersonId(id: string) {
	if (!isId(id))
		throw new AppError("not_found", "Person not found", { details: { reason: "person_missing" } });
	return id;
}

export function mergeRoleId(id: string, action: "merge" | "unmerge") {
	if (!isId(id))
		throw new AppError(
			"conflict",
			action === "merge"
				? "This role is no longer available. Reload the person."
				: "There is no role merge to undo for this person.",
		);
	return id;
}

export function checkMergeId(id: string | undefined) {
	if (id !== undefined && !isId(id))
		throw new AppError("conflict", "This undo was offered for a different merge.", {
			details: { reason: "stale_merge" },
		});
}

export function checkOrganizationId(id: string | null) {
	if (id !== null && !isId(id))
		throw new AppError("bad_request", "The chosen organisation does not exist", {
			details: { reason: "organization_missing" },
		});
}

export function checkStoppedPerson(id: string) {
	if (!isId(id)) throw new AppError("conflict", "The Google contact changed. Review it again.");
}

export function validPeopleFilters(query: PeopleQuery) {
	return (
		query.tagIds.every(isId) && (query.organizationId === undefined || isId(query.organizationId))
	);
}

/** Unknown selections are skipped. A missing required filter matches nobody.
 * Keep an empty explicit selection distinct from an omitted one (export all). */
export function exportSelection<T extends ExportQuery>(query: T): T {
	if (query.ids === undefined && validPeopleFilters(query)) return query;
	return { ...query, tagIds: [], organizationId: undefined, ids: query.ids?.filter(isId) ?? [] };
}
