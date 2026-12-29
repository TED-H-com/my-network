import { Link } from "wouter";
import type { MergeResult } from "../../../shared/api.ts";
import { ApiError } from "../../data/client.ts";
import { joinSentences, type TranslateFn } from "../../i18n/index.tsx";

export function personUndoMessage(t: TranslateFn, result: MergeResult) {
	const messages = [t(result.googleContactDeleted ? "people.undoGoogleDeleted" : "people.undone")];
	if (result.keptLaterAdditions) messages.push(t("people.undoKeptAdditions"));
	if (result.skippedCardLinks) messages.push(t("people.undoSkippedCards"));
	if (result.selfNotRestored) messages.push(t("people.undoSelf"));
	if (result.noteNeedsReview) messages.push(t("people.undoNote"));
	if (result.fieldsErased) messages.push(t("people.undoErased"));
	if (result.keptTags)
		messages.push(t("people.undoKeptTags", { tags: result.keptTags.join(", ") }));
	if (result.keptRejections)
		messages.push(t("people.undoKeptRejections", { faces: result.keptRejections.join(", ") }));
	return joinSentences(...messages);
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
