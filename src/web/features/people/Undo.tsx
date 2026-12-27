import { Link } from "wouter";
import type { MergeResult } from "../../../shared/api.ts";
import { ApiError } from "../../data/client.ts";
import type { TranslateFn } from "../../i18n/index.tsx";

export function personUndoMessage(t: TranslateFn, result: MergeResult) {
	const messages = [
		t(result.googleContactDeleted ? "people.undoGoogleDeleted" : "overview.undone"),
	];
	if (result.keptLaterAdditions) messages.push(t("people.undoKeptAdditions"));
	if (result.skippedCardLinks) messages.push(t("people.undoSkippedCards"));
	return messages.join(" ");
}

export function personUndoError(t: TranslateFn, error: Error) {
	if (!(error instanceof ApiError)) return error.message;
	switch (error.reason) {
		case "stale_merge":
			return t("people.undoStale");
		case "later_person_merge":
			return t("people.undoLaterPersonMerge");
		case "later_role_merge":
			return t("people.undoLaterRoleMerge");
		case "not_merged":
			return t("people.undoNotMerged");
		case "person_missing":
			return t("people.undoPersonMissing");
		case "missing_merge":
			return t("people.undoMissingMerge");
		case "merge_mismatch":
			return t("people.undoMismatch");
		default:
			return error.message;
	}
}

/** Open the existing role undo notice for exactly the operation that blocks this undo. */
export function laterRoleMergeLink(t: TranslateFn, error: Error | null, personId: string) {
	if (!(error instanceof ApiError) || error.reason !== "later_role_merge") return null;
	const { mergedId, mergeId } = error.details;
	if (typeof mergedId !== "string" || typeof mergeId !== "string") return null;
	const params = new URLSearchParams({ mergedRole: mergedId, mergeId });
	return (
		<Link className="underline" href={`/people/${personId}?${params}`}>
			{t("people.undoLaterRoleMerge")}
		</Link>
	);
}
