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
import { contactActions } from "./model.ts";

type Meeting = Pick<PersonCard, "receivedDate" | "occasion" | "createdAt">;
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
	if (language === "zh-TW")
		return `${day.getUTCFullYear()} 年 ${day.getUTCMonth() + 1} 月 ${day.getUTCDate()} 日`;
	return day.toLocaleDateString("en-GB", { dateStyle: "long", timeZone: "UTC" });
}

// The person detail contains only confirmed cards. Never combine facts from different cards.
export function letterTemplate(
	person: Recipient,
	language: UiLanguage,
	signature: string,
	edits: Partial<Letter> = {},
): Letter {
	const en = language === "en";
	const name = displayText(person.name, en ? "latin" : "local").trim();
	const meeting = person.cards
		.filter((card) => card.receivedDate || card.occasion.trim())
		.sort(
			(a, b) =>
				(b.receivedDate ?? "").localeCompare(a.receivedDate ?? "") ||
				b.createdAt.localeCompare(a.createdAt),
		)[0];
	const occasion = meeting?.occasion.trim() ?? "";
	const date = meeting?.receivedDate ? meetingDate(meeting.receivedDate, language) : "";
	const at = occasion ? ` at ${occasion}` : "";
	const when = date ? ` on ${date}` : "";
	const place = occasion ? `在${spaced(occasion)}` : "";
	const details = date ? `在 ${date}${occasion ? `的${spaced(occasion)}` : ""}` : place;
	const subject = en ? `Great to meet you${at}` : `很高興${place}認識您`;
	const message = en
		? `${name ? `Dear ${name},` : "Hello,"}\n\nIt was a pleasure to meet you${at}${when}.\nI look forward to staying in touch.\n\nBest regards,`
		: `${name ? `${name} ` : ""}您好：\n\n很高興${details}認識您。\n期待日後有機會進一步交流。\n\n敬祝\n商祺`;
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
				const en = language === "en";
				const kind = (
					en
						? { phone: "Tel", mobile: "Mobile", fax: "Fax" }
						: { phone: "電話", mobile: "手機", fax: "傳真" }
				)[c.kind];
				const number = c.extension
					? `${splitExtension(value).number} ${en ? "ext." : "分機"} ${c.extension}`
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
