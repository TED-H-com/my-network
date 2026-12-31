import { type Bilingual, displayText, joinBilingual } from "../../../shared/bilingual.ts";
import {
	type Contact,
	heldRoleTitles,
	type Identity,
	isActiveContact,
	type PersonCard,
	type PersonDetail,
} from "../../../shared/model.ts";
import { splitExtension } from "../../../shared/phone.ts";
import type { UiLanguage } from "../../../shared/vocab.ts";
import { translate } from "../../i18n/index.tsx";
import { contactActions } from "./model.ts";

type Meeting = Pick<PersonCard, "id" | "receivedDate" | "occasion">;
type Recipient = { name: Bilingual; cards: readonly Meeting[] };
export interface Letter {
	subject: string;
	message: string;
	signature: string;
}

// Chinese text keeps a space next to Latin letters and digits, as the app's own texts do.
function spaced(text: string) {
	const edge = /[\p{Script=Latin}\d]/u;
	return `${edge.test(text.at(0) ?? "") ? " " : ""}${text}${edge.test(text.at(-1) ?? "") ? " " : ""}`;
}

function meetingDate(iso: string, language: UiLanguage) {
	const day = new Date(iso);
	return translate(language, "people.letter.template.date", {
		year: day.getUTCFullYear(),
		month:
			language === "en"
				? day.toLocaleDateString("en-GB", { month: "long", timeZone: "UTC" })
				: day.getUTCMonth() + 1,
		day: day.getUTCDate(),
	});
}

// A receipt date alone says nothing about a meeting. Only quote the selected card.
export function letterTemplate(
	person: Recipient,
	language: UiLanguage,
	signature: string,
	edits: Partial<Letter> = {},
	meetingId = "",
): Letter {
	const name = displayText(person.name, language === "en" ? "latin" : "local").trim();
	const greeting = name
		? translate(language, "people.letter.template.greeting", { name })
		: translate(language, "people.letter.template.hello");
	const meeting = person.cards.find((card) => card.id === meetingId);
	const event = meeting?.occasion.trim();
	let subject = translate(language, "people.letter.template.subject");
	let sentence = "";
	if (event) {
		const occasion = language === "zh-TW" ? spaced(event) : event;
		subject = translate(language, "people.letter.template.meetingSubject", { occasion });
		sentence = meeting?.receivedDate
			? translate(language, "people.letter.template.datedMeeting", {
					occasion,
					date: meetingDate(meeting.receivedDate, language),
				})
			: translate(language, "people.letter.template.meeting", { occasion });
	}
	const closing = translate(language, "people.letter.template.closing");
	const message = `${greeting}\n\n${sentence ? `${sentence}\n` : ""}${closing}`;
	return { subject, message, signature, ...edits };
}

export function resetField(edits: Partial<Letter>, field: keyof Letter) {
	const next = { ...edits };
	delete next[field];
	return next;
}

// Deliberately take only the owner's name and one role. No personal contact points.
export function publicSignature(name: Bilingual, role: Identity, language: UiLanguage) {
	const text = (value: Bilingual) =>
		displayText(value, language === "en" ? "latin" : "local").trim();
	const phones: string[] = [],
		emails: string[] = [],
		sites: string[] = [];
	for (const c of role.contacts.filter(isActiveContact)) {
		const value = (c.value || c.normalized).trim();
		if (!value) continue;
		switch (c.kind) {
			case "phone":
			case "mobile":
			case "fax": {
				// As printed on the card (the page shows the same by default), with the kind named so a fax
				// number is not taken for a phone number.
				const kind = translate(language, `people.letter.template.${c.kind}`);
				const number = c.extension
					? `${splitExtension(value).number} ${translate(language, "people.letter.template.extension")} ${c.extension}`
					: value;
				phones.push(`${kind} ${number}`);
				break;
			}
			case "email":
				emails.push(value);
				break;
			case "website":
				sites.push(value);
				break;
		}
	}
	return [
		text(name),
		...heldRoleTitles(role).map((t) => text(t.title)),
		text(role.department),
		role.organization && text(role.organization.name),
		...phones,
		...emails,
		...sites,
	]
		.filter(Boolean)
		.join("\n");
}

// Preserve My cards order within each group, including when a former role is marked primary.
export function senderRoles(owner: Pick<PersonDetail, "identities"> | null) {
	return [...(owner?.identities ?? [])].sort((a, b) => Number(b.isCurrent) - Number(a.isCurrent));
}

export function recipients(person: Pick<PersonDetail, "identities" | "contacts">) {
	function addresses(contacts: Contact[], organization = "") {
		return contacts.flatMap((contact) => {
			if (contact.kind !== "email") return [];
			return [contact.value, contact.valueLatin].flatMap((value, i) => {
				// The normalized comparison key belongs to the primary printed value.
				const source = i === 0 ? contact : { ...contact, normalized: "" };
				const href = value && contactActions(source, value)?.href;
				return href
					? [
							{
								value: `${contact.id}-${i}`,
								label: [value, contact.label, organization].filter(Boolean).join(" · "),
								href,
							},
						]
					: [];
			});
		});
	}
	return [
		...person.identities.flatMap((role) =>
			addresses(role.contacts, role.organization ? joinBilingual(role.organization.name) : ""),
		),
		...addresses(person.contacts),
	];
}

export function letterBody({ message, signature }: Letter) {
	return `${message}\n\n${signature}`;
}

const MAILTO_LIMIT = 2000;
/** Start with the contact page's encoded mailto address. RFC 6068 uses CRLF, never form encoding. */
export function mailtoLink(address: string | undefined, letter: Letter) {
	if (!address) return null;
	const { subject } = letter;
	const body = letterBody(letter);
	if (address.length + subject.length + body.length > MAILTO_LIMIT) return null;
	const href = `${address}?subject=${encodeURIComponent(subject.replace(/[\r\n]+/g, " "))}&body=${encodeURIComponent(body.replace(/\r\n?|\n/g, "\r\n"))}`;
	return href.length <= MAILTO_LIMIT ? href : null;
}
