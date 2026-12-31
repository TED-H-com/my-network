import type { ComparisonItem, ReadingDifference } from "../../../shared/api.ts";
import { editFromDetail, personSaveSchema } from "../../../shared/edit.ts";
import { cardsApi } from "../../data/cards.ts";
import { ApiError } from "../../data/client.ts";
import { peopleApi } from "../../data/people.ts";
import { editorChecks } from "../people/model.ts";
import { applyReading } from "./applyReading.ts";

// The existing draft PUT has no history. Keep the previous document only while
// this comparison is open and send the version we just wrote as the undo base.
export type Undo = () => Promise<unknown>;

export async function saveReading(
	item: ComparisonItem,
	selected: ReadingDifference[],
): Promise<Undo> {
	const { base, cardId, personId, identityIds, baseUpdatedAt } = item;
	if (base) {
		const draft = applyReading(base, selected);
		await cardsApi.save(cardId, draft, base);
		return () => cardsApi.save(cardId, base, draft);
	}
	if (!personId || !identityIds || !baseUpdatedAt)
		throw new ApiError("unexpected_reply", "Missing comparison version", 0);
	const current = await peopleApi.person(personId);
	if (current.updatedAt !== baseUpdatedAt) throw new ApiError("conflict", "Person changed", 409);
	const before = editFromDetail(current);
	const edit = editorChecks(before).preserveTitles(
		applyReading(before, selected, { cardId, identityIds }),
	);
	if (!personSaveSchema.safeParse({ edit, baseUpdatedAt }).success)
		throw new ApiError("bad_request", "Invalid person edit", 400);
	const saved = await peopleApi.save(personId, { edit, baseUpdatedAt });
	return () => peopleApi.save(personId, { edit: before, baseUpdatedAt: saved.updatedAt });
}
