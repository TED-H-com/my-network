import type { PersonMergeRecord } from "./merge-record.ts";

export function transferredRows(
	record: Pick<PersonMergeRecord, "identities" | "titles" | "contacts">,
) {
	const titleIds = new Set(record.titles.map((row) => row.id));
	const contactIds = new Set(record.contacts.map((row) => row.id));
	for (const role of record.identities) {
		for (const id of role.children?.titleIds ?? []) titleIds.add(id);
		for (const id of role.children?.contactIds ?? []) contactIds.add(id);
	}
	return { titleIds, contactIds };
}

export function contributedNote(record: PersonMergeRecord) {
	if (record.noteContribution !== undefined) return record.noteContribution;
	const { before, after } = record.fields;
	if (!after.note) return undefined;
	return before.note?.trim() ? after.note.slice(before.note.length + 2) : after.note;
}

export function transferred(record: PersonMergeRecord) {
	const { titleIds, contactIds } = transferredRows(record);
	const fields = { ...record.fields.after };
	delete fields.note;
	const roleFields = new Map(
		record.identityFields.map((change) => [change.id, { ...change.after }]),
	);
	// Undo leaves later answers on the keeper. Remember the version that
	// actually crossed over so a refreshed question can keep the same ID.
	const copiedQuestions = new Map<string, string>();
	for (const { before, after } of record.reviewChanges ?? [])
		if (after && before.person_id === record.mergedId)
			copiedQuestions.set(before.id, after.payload_json);
	const detailIds = [...titleIds, ...contactIds, ...record.identities.map((role) => role.id)];
	const ids = new Set([
		...detailIds,
		...record.cardIds,
		...record.photoIds,
		...record.faceIds,
		...record.reviewItemIds,
	]);
	return {
		contactIds,
		detailIds,
		copiedQuestions,
		ids,
		fields,
		roleFields,
		note: contributedNote(record),
		sequence: record.noteSequence?.groupId,
	};
}
export type Transfer = ReturnType<typeof transferred>;

// Match complete paragraphs, including a contribution spanning several of
// them. A phrase inside an owner-written sentence is not a contribution.
export function contributionIndex(note: string, part: string) {
	const paragraphs = note.split("\n\n");
	const parts = part.split("\n\n");
	return paragraphs.findIndex(
		(text, i) => text === parts[0] && parts.every((p, j) => p === paragraphs[i + j]),
	);
}
