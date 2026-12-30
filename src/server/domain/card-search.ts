import { type CountryCode, parsePhoneNumberFromString } from "libphonenumber-js/max";
import { type Bilingual, matchKey, matchKeyWithLiterals } from "../../shared/bilingual.ts";
import type { Relationship } from "../../shared/confirm.ts";
import type { ExtractedContact } from "../../shared/extraction.ts";
import type { CardTable } from "../db/schema.ts";
import { draftOf } from "./card-draft.ts";
import { normalizePhone } from "./normalize.ts";

export function meetingColumns(relationship: Relationship) {
	return {
		received_date: relationship.receivedDate,
		occasion: relationship.occasion.trim(),
		introducer_text: relationship.introducerText.trim(),
		introducer_person_id: relationship.introducerPersonId,
		note: relationship.note.trim(),
	};
}

type SearchCard = Pick<CardTable, "draft_json" | "occasion" | "introducer_text" | "note">;

/** One field per line, including the working copy only, never the original reading or codes. */
export function cardSearchText(card: SearchCard, region: CountryCode): string {
	const draft = draftOf(card);
	const keys = new Set<string>();
	function add(value: string) {
		if (!value) return;
		keys.add(matchKey(value));
		// Keep a second spelling only where removing LIKE punctuation would lose information.
		if (/[%_\\]/.test(value.normalize("NFKC"))) keys.add(matchKeyWithLiterals(value));
	}
	function both(value: Bilingual) {
		add(value.local);
		add(value.latin);
	}
	function contact({ kind, value, valueLatin, label, extension }: ExtractedContact) {
		add(label);
		add(value);
		add(valueLatin);
		if (kind === "phone" || kind === "mobile" || kind === "fax") {
			add(extension);
			const { normalized, plausible } = normalizePhone(value, region);
			add(normalized);
			if (plausible) add(parsePhoneNumberFromString(normalized)?.formatNational() ?? "");
		}
	}
	both(draft.person.name);
	add(draft.person.reading);
	add(draft.person.nickname);
	for (const role of draft.identities) {
		both(role.organization);
		both(role.department);
		role.titles.forEach(both);
		role.contacts.forEach(contact);
	}
	draft.sharedContacts.forEach(contact);
	draft.otherText.forEach(add);
	add(card.occasion);
	add(card.introducer_text);
	add(card.note);
	keys.delete("");
	return [...keys].join("\n");
}

/** The 200-character query bounds the number of terms. Keep every distinct one. */
export function cardSearchTerms(q: string) {
	return new Set(q.split(/\s+/u).map(matchKeyWithLiterals).filter(Boolean));
}
