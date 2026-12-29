import { type CardDraft, cardDraftSchema, emptyDraft } from "../../shared/extraction.ts";
import type { CardTable } from "../db/schema.ts";

/** The draft as stored; an empty draft when nothing is stored yet or it no longer parses. */
export function draftOf(card: Pick<CardTable, "draft_json">): CardDraft {
	if (card.draft_json === null) return emptyDraft();
	try {
		const parsed = cardDraftSchema.safeParse(JSON.parse(card.draft_json));
		return parsed.success ? parsed.data : emptyDraft();
	} catch {
		return emptyDraft();
	}
}
