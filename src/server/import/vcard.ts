import { Buffer } from "node:buffer";
import type { DraftIdentity, ExtractedContact } from "../../shared/extraction.ts";
import { isTaxId, TAX_ID_LABEL, taxIdContact, taxIdDigits } from "../../shared/tax-id.ts";
import type { ContactKind } from "../../shared/vocab.ts";
import { decodeUriPart } from "../export/content-line.ts";
import { EXPORT_LABELS } from "../export/labels.ts";
import type {
	ParsedVCardAddress,
	ParsedVCardContact,
	ParsedVCardSocial,
} from "../export/parse-vcard.ts";
import { blocks, type CardFields, cardFields } from "./card-fields.ts";
import {
	addDetail,
	addressText,
	dateValue,
	detail,
	fill,
	fullName,
	newContact,
	structuredName,
} from "./draft.ts";
import {
	alternatives,
	readEnglishRole,
	readPeriod,
	readRoles,
	roleNames,
	variant,
} from "./roles.ts";
import { nativeTags, pointState, restoreTitles } from "./transfer.ts";
import type { ImportedContact, ImportedRole } from "./types.ts";

function mimeType(bytes: Uint8Array) {
	const head = Buffer.from(bytes.buffer, bytes.byteOffset, Math.min(bytes.length, 12));
	if (head.subarray(0, 3).equals(Buffer.from([255, 216, 255]))) return "image/jpeg";
	if (head.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])))
		return "image/png";
	const ascii = head.toString("latin1");
	if (/^GIF8[79]a/.test(ascii)) return "image/gif";
	if (ascii.startsWith("RIFF") && ascii.startsWith("WEBP", 8)) return "image/webp";
	if (ascii.startsWith("ftyp", 4)) {
		const heic = /^(?:heic|heix|hevc|hevx|heim|heis|hevm|hevs)$/;
		if (heic.test(ascii.slice(8))) return "image/heic";
		// Some encoders use mif1 as the major brand and HEIC as a compatible brand.
		if (ascii.endsWith("mif1")) {
			const file = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
			const end = Math.min(file.length, file.readUInt32BE(0));
			for (let i = 16; i + 4 <= end; i += 4)
				if (heic.test(file.toString("latin1", i, i + 4))) return "image/heic";
		}
	}
	return null;
}

function photos({ card }: CardFields, contact: ImportedContact) {
	for (const photo of card.photos) {
		if (photo === "link") contact.skipped.push("Photo is a link and was not fetched");
		else if (photo === "too-large") contact.skipped.push("Photo exceeds 15 MB");
		else {
			const mime = photo === "invalid" ? null : mimeType(photo);
			if (!mime || photo === "invalid") contact.skipped.push("Photo is not a supported image");
			else if (contact.photo) contact.skipped.push("Additional photo");
			else contact.photo = { bytes: photo, mime };
		}
	}
}

function names({ card, names, own }: CardFields, contact: ImportedContact) {
	const person = contact.draft.person;
	person.nickname = card.nickname;
	person.reading = card.reading;
	for (const [i, entry] of card.formattedNames.entries()) {
		const side = names[i];
		if (side) person.name[side] = entry.value;
		else {
			const value =
				own && card.version === "4.0" && entry.language
					? variant(entry.value, entry.language, true)
					: fullName(entry.value);
			if (
				(value.local && person.name.local && value.local !== person.name.local) ||
				(value.latin && person.name.latin && value.latin !== person.name.latin)
			)
				contact.skipped.push(`Alternate name ${entry.value}`);
			fill(person.name, value);
		}
	}
	const keepFormatted = names.length || (own && card.formattedNames.some((entry) => entry.value));
	for (const n of card.structuredNames) {
		const composed = structuredName(contact, n.family, n.given, n.additional, n.prefix, n.suffix);
		if (!keepFormatted) fill(person.name, composed);
	}
}

type Entry = ParsedVCardContact | ParsedVCardAddress;
const standard =
	/^(?:HOME|HOMEPAGE|WORK|PREF|VOICE|CELL|MOBILE|FAX|MSG|VIDEO|PAGER|BBS|MODEM|CAR|ISDN|PCS|DOM|INTL|POSTAL|PARCEL|INTERNET|X400|TEXT|TEXTPHONE|OTHER|MAIN|IPHONE|PERSONAL|BUSINESS|URI|JPEG)$/i;
const services = new Map<string, ContactKind>([
	["line", "line"],
	["wechat", "wechat"],
	["weixin", "wechat"],
	["whatsapp", "whatsapp"],
	["telegram", "telegram"],
	["tg", "telegram"],
	["facebook", "facebook"],
	["instagram", "instagram"],
	["linkedin", "linkedin"],
	["x", "x"],
	["twitter", "x"],
	["other", "other"],
]);

function label(entry: Entry, social = false) {
	const apple = /^_\$!<(.+)>!\$_$/.exec(entry.label)?.[1];
	if (/^homepage$/i.test(entry.label) || (apple && standard.test(apple))) return "";
	return (
		apple ||
		entry.label ||
		entry.types.find((t) => !standard.test(t) && !(social && services.has(t.toLowerCase()))) ||
		""
	);
}

function service(entry: ParsedVCardSocial): ContactKind {
	for (const key of [entry.service, ...entry.types, entry.uri.split(":", 1)[0] ?? ""]) {
		const kind = services.get(key.toLowerCase());
		if (kind) return kind;
	}
	const host = /^https?:\/\/(?:www\.)?([^/:?#]+)/i.exec(entry.uri)?.[1]?.toLowerCase();
	if (host === "wa.me") return "whatsapp";
	if (host === "t.me") return "telegram";
	if (host === "line.me") return "line";
	return services.get(host?.replace(/\.com$/, "") ?? "") ?? "other";
}

function isRetired(entry: Entry) {
	return entry.params["X-STATUS"]?.toUpperCase() === "RETIRED";
}

function addresses({ card, labels, own, metadata }: CardFields, contact: ImportedContact) {
	const result = new Map<ParsedVCardAddress, ExtractedContact>();
	for (const group of alternatives(card.addresses)) {
		// Never merge a retired alternative into a live address with the same ALTID.
		const paired = new Map<boolean, ExtractedContact>();
		for (const address of group) {
			const index = labels.findIndex(
				(l) =>
					l.group.toLowerCase() === address.group.toLowerCase() &&
					(!l.language || l.language === address.language) &&
					(!l.params.TYPE ||
						l.params.TYPE.split(",").some((t) =>
							address.types.some((a) => a.toLowerCase() === t.toLowerCase()),
						)),
			);
			const formatted = index < 0 ? "" : labels.splice(index, 1)[0]?.value;
			const param = own ? address.formattedLabel : address.formattedLabel.replace(/\\[nN]/g, "\n");
			const retired = isRetired(address);
			const first = paired.get(retired);
			const value = addressText(retired ? null : contact, address, param || formatted);
			const entry = metadata
				? {
						kind: "address" as const,
						label: address.label,
						extension: "",
						value: address.language === "en" ? "" : address.street,
						valueLatin: address.language === "en" ? address.street : "",
					}
				: detail("address", value, label(address));
			if (first && !(first.value && entry.value) && !(first.valueLatin && entry.valueLatin)) {
				first.value ||= entry.value;
				first.valueLatin ||= entry.valueLatin;
			} else {
				result.set(address, entry);
				paired.set(retired, entry);
			}
		}
	}
	for (const orphan of labels)
		addDetail(contact, detail("address", orphan.value), /\bHOME\b/i.test(orphan.params.TYPE ?? ""));
	return result;
}

function details(fields: CardFields, contact: ImportedContact) {
	const { card, detailOrder } = fields;
	const grouped = readRoles(fields, contact);
	readEnglishRole(fields, contact);
	const formatted = addresses(fields, contact);
	const roles = contact.draft.identities;
	// The address-book export has no groups. There, a further role's details carry the role's name
	// as their label and the main role's work details carry none; nothing else says whose one is.
	const addressBook = fields.own && card.version === "3.0";
	const main = roles.find((role) => role.isPrimary);
	const named = new Map<string, DraftIdentity | null>();
	if (addressBook) {
		for (const [index, role] of roles.entries()) {
			if (role === main) continue;
			for (const name of roleNames(role, contact.roles[index]))
				named.set(name, named.has(name) && named.get(name) !== role ? null : role);
		}
	}
	function holder(entry: Entry, value: ExtractedContact, home: boolean) {
		// An account link is written without a type and labelled with its service, never a role.
		const byName = entry.label && entry.types.length ? named.get(entry.label) : undefined;
		if (byName) {
			// The label was the role's name, not something printed beside the detail.
			value.label = "";
			return byName;
		}
		if (home) return undefined;
		const work = !entry.label && entry.types.some((type) => /^work$/i.test(type));
		return work || roles.length === 1 ? main : undefined;
	}
	let pointIndex = 0;
	function place(entry: Entry, value: ExtractedContact, owner?: DraftIdentity) {
		if (fields.metadata) {
			const correction = fields.metadata.points[pointIndex++];
			value.label = correction?.label ?? entry.label;
			value.value = correction?.value ?? value.value;
			value.valueLatin = correction?.valueLatin ?? value.valueLatin;
			value.extension = correction?.extension ?? value.extension;
			pointState(
				contact,
				value,
				correction?.primary ?? entry.params.PREF === "1",
				isRetired(entry),
			);
		}
		if (!value.value.trim() && !value.valueLatin.trim()) return false;
		if (!fields.metadata && isRetired(entry)) {
			contact.skipped.push(`Retired ${value.kind} ${value.value || value.valueLatin}`);
			return false;
		}
		const group = entry.group.toLowerCase();
		const home =
			/^personal\d+$/.test(group) ||
			entry.types.some((t) => /^home$/i.test(t)) ||
			entry.label === "_$!<Home>!$_";
		const role =
			owner ?? grouped.get(group) ?? (addressBook ? holder(entry, value, home) : undefined);
		if (role) role.contacts.push(value);
		else if (addressBook) contact.draft.sharedContacts.push(value);
		else addDetail(contact, value, home);
		return true;
	}
	let tax = 0,
		tel = 0,
		email = 0,
		url = 0,
		adr = 0,
		social = 0;
	let before: { entry: ParsedVCardAddress; value: ExtractedContact } | undefined;
	for (const key of detailOrder) {
		const previous = before;
		before = undefined;
		if (key === "X-TAX-ID") {
			const entry = card.taxIds[tax++];
			if (!entry?.value) continue;
			const digits = taxIdDigits(entry.value);
			const only = roles.length === 1 ? roles[0] : undefined;
			if (only && digits) place({ ...entry, label: TAX_ID_LABEL }, taxIdContact(digits), only);
			// The address-book export also wrote the number into the note, where it stays.
			else if (!addressBook)
				contact.extras.push({ label: entry.label || "Tax id", value: entry.value });
		} else if (key === "TEL") {
			const entry = card.phones[tel++];
			if (!entry) continue;
			const kind = entry.types.some((t) => /^fax$/i.test(t))
				? "fax"
				: entry.types.some((t) => /^(cell|mobile)$/i.test(t))
					? "mobile"
					: "phone";
			const value = entry.params["X-PRINTED"] ?? entry.value;
			const name = fields.metadata ? entry.label : label(entry);
			place(
				entry,
				fields.metadata || entry.literal
					? { kind, value, valueLatin: "", label: name, extension: entry.extension }
					: detail(kind, value, name, entry.extension),
			);
		} else if (key === "EMAIL" || key === "URL") {
			const entry = key === "EMAIL" ? card.emails[email++] : card.urls[url++];
			if (entry)
				place(entry, detail(key === "EMAIL" ? "email" : "website", entry.value, label(entry)));
		} else if (key === "ADR") {
			const entry = card.addresses[adr++];
			if (!entry) continue;
			const value = formatted.get(entry);
			if (!value) continue;
			// The address-book export writes an address printed in two scripts as two lines, one
			// after the other, alike in everything but the script.
			if (
				addressBook &&
				previous &&
				!previous.value.value !== !value.value &&
				!previous.value.valueLatin !== !value.valueLatin &&
				(!/^adr\d+$/i.test(entry.group) || previous.entry.group === entry.group) &&
				previous.entry.label === entry.label &&
				previous.entry.types.join().toLowerCase() === entry.types.join().toLowerCase()
			) {
				previous.value.value ||= value.value;
				previous.value.valueLatin ||= value.valueLatin;
			} else if (place(entry, value)) before = { entry, value };
		} else {
			const entry = card.socials[social++];
			if (!entry) continue;
			const kind = service(entry);
			const handle = entry.params["X-HANDLE"] ?? entry.params["X-USER"];
			const opaque = /^[a-z][a-z0-9+.-]*:(?!\/\/)(.*)$/i.exec(entry.uri);
			const value =
				key === "X-OTHER-CONTACT"
					? entry.uri
					: (handle ?? (kind !== "other" && opaque?.[1] ? decodeUriPart(opaque[1]) : entry.uri));
			place(entry, detail(kind, value, label(entry, true)));
		}
	}
}

interface Fact {
	/** False when the line is one of this product's facts, but stays in the note as text. */
	taken: boolean;
	/** For free text that was taken: where the lines after it belong, until another fact begins. */
	extend?: (line: string) => void;
}

/**
 * Reads "<label> (<role>): <text>" for the one role that goes by that name. Null when the line
 * does not begin with the label, undefined when it does and no single role answers to the name.
 */
function roleLine(contact: ImportedContact, line: string, label: string) {
	const start = `${label} (`;
	if (!line.startsWith(start)) return null;
	const found: { info: ImportedRole; text: string }[] = [];
	for (const [index, role] of contact.draft.identities.entries()) {
		const info = contact.roles[index];
		const head = roleNames(role, info)
			.map((name) => `${start}${name}): `)
			.find((prefix) => line.startsWith(prefix));
		if (info && head) found.push({ info, text: line.slice(head.length) });
	}
	return found.length === 1 ? found[0] : undefined;
}

/** One line of the paragraph of facts the exports end a note with. Null when it begins no fact. */
function readFact(contact: ImportedContact, line: string): Fact | null {
	const cut = line.indexOf(": ");
	const key = cut < 0 ? "" : line.slice(0, cut);
	const text = cut < 0 ? "" : line.slice(cut + 2);
	for (const labels of Object.values(EXPORT_LABELS)) {
		if (key === labels.followupNote) {
			if (contact.nextFollowupNote) return { taken: false };
			contact.nextFollowupNote = text;
			return {
				taken: true,
				extend: (more) => {
					contact.nextFollowupNote += `\n${more}`;
				},
			};
		}
		if (key === labels.lastContacted || key === labels.nextFollowup) {
			const field = key === labels.lastContacted ? "lastContactedDate" : "nextFollowupDate";
			const date = dateValue(text);
			if (!date || contact[field]) return { taken: false };
			contact[field] = date;
			return { taken: true };
		}
		// What a card was received with belongs to a card. An imported contact has none.
		if ([labels.received, labels.occasion, labels.introducer, labels.cardNote].includes(key))
			return { taken: false };
		const period = roleLine(contact, line, labels.rolePeriod);
		if (period !== null) {
			const dates = period ? readPeriod(period.text, labels) : null;
			if (!period || !dates || period.info.startDate || period.info.endDate)
				return { taken: false };
			Object.assign(period.info, dates);
			return { taken: true };
		}
		const remark = roleLine(contact, line, labels.roleNote);
		if (remark !== null) {
			if (!remark || remark.info.note) return { taken: false };
			const { info } = remark;
			info.note = remark.text;
			return {
				taken: true,
				extend: (more) => {
					info.note += `\n${more}`;
				},
			};
		}
	}
	return null;
}

/**
 * Takes back out of the note what this product's exports wrote into it: each number that has an
 * extension, the tax ID that is back on its role, the dates of the relationship, and each role's
 * period and remark where the complete form put them. Left there, the next export would write every
 * one of them a second time.
 */
function ownerNote(fields: CardFields, contact: ImportedContact) {
	const asides = new Set<string>();
	for (const phone of fields.card.phones) {
		if (!phone.extension) continue;
		for (const labels of Object.values(EXPORT_LABELS))
			asides.add(`${phone.value} ${labels.extension} ${phone.extension}`);
	}
	for (const role of contact.draft.identities)
		for (const { value } of role.contacts.filter(isTaxId)) asides.add(`${TAX_ID_LABEL}: ${value}`);
	const paragraphs: string[] = [];
	for (const paragraph of contact.note.split("\n\n")) {
		const lines = paragraph.split("\n").filter((line) => !asides.has(line));
		if (lines.length) paragraphs.push(lines.join("\n"));
	}
	// The facts are the last paragraph. The owner's own words above it are never searched.
	const kept: string[] = [];
	let extend: Fact["extend"];
	for (const line of paragraphs.pop()?.split("\n") ?? []) {
		const fact = readFact(contact, line);
		if (fact) extend = fact.extend;
		if (fact ? !fact.taken : !extend) kept.push(line);
		else if (!fact) extend?.(line);
	}
	if (kept.length) paragraphs.push(kept.join("\n"));
	contact.note = paragraphs.join("\n\n");
}

function restoreMetadata(contact: ImportedContact, data: NonNullable<CardFields["metadata"]>) {
	const { person, identities } = contact.draft;
	Object.assign(person.name, data.name);
	person.nickname = data.nickname ?? person.nickname;
	person.reading = data.reading ?? person.reading;
	contact.note = data.note ?? contact.note;
	contact.lastContactedDate = data.lastContactedDate;
	contact.nextFollowupDate = data.nextFollowupDate;
	contact.nextFollowupNote = data.nextFollowupNote;
	for (const [i, role] of identities.entries()) {
		const info = contact.roles[i];
		const source = data.roles[i];
		if (!info || !source) continue;
		role.organizationKind = source.kind ?? role.organizationKind;
		role.isPrimary = source.primary;
		Object.assign(role.organization, source.organization);
		Object.assign(role.department, source.department);
		info.startDate = source.startDate;
		info.endDate = source.endDate;
		info.note = source.note;
		restoreTitles(role, info, source.titleOrder, info.isCurrent);
		for (const [index, title] of role.titles.entries())
			Object.assign(title, source.titles?.[index]);
	}
}

export function readCards(text: string, accept: (contact: ImportedContact) => void) {
	let position = 0;
	for (const lines of blocks(text)) {
		position++;
		const fields = cardFields(lines);
		if (!fields) continue;
		const contact = newContact(position);
		contact.skipped = fields.skipped;
		if (fields.metadata) {
			contact.tags = fields.card.categories.map((name, i) => fields.metadata?.tags?.[i] ?? name);
			nativeTags(contact, fields.metadata.categories);
		} else
			contact.tags = fields.card.categories.filter(
				(tag) => !/^(?:\* )?(?:myContacts|starred)$/i.test(tag.trim()),
			);
		contact.note = fields.notes.join("\n\n");
		names(fields, contact);
		details(fields, contact);
		if (fields.metadata) restoreMetadata(contact, fields.metadata);
		else if (fields.own) ownerNote(fields, contact);
		photos(fields, contact);
		accept(contact);
	}
}
