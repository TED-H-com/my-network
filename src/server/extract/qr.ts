import { type Bilingual, hasNonLatinScript, matchKey } from "../../shared/bilingual.ts";
import {
	type ExtractedIdentity,
	MAX_QR_TEXT_UNITS,
	type OmittedQrCode,
} from "../../shared/extraction.ts";
import { printedTaxId, TAX_ID_LABEL, taxIdDigits } from "../../shared/tax-id.ts";
import type { ContactKind } from "../../shared/vocab.ts";
import type { ParsedVCard } from "../export/parse-vcard.ts";
import type { QrPayload } from "../qr/payload.ts";
import { checkLimit, ReadingLimitError } from "./limits.ts";

/**
 * What the codes printed on a card say, gathered into one list of facts. A QR code is decoded
 * exactly, character for character, so these are the most reliable values a card offers: they are
 * used to check the reading of the print and to fill what the print does not show.
 */
export interface QrFacts {
	names: string[];
	readings: string[];
	/**
	 * Organisation, department and title as the code pairs them. A code that gives several titles
	 * for one organisation yields one role per title; an empty string is a part the code leaves out.
	 */
	roles: Array<{ organization: string; department: string; title: string }>;
	emails: string[];
	phones: Array<{ value: string; extension: string; kind: "mobile" | "phone" | "fax" }>;
	addresses: string[];
	/** Websites and profile links. `kind` is the contact kind the link belongs to. */
	links: Array<{ url: string; kind: ContactKind; handle: string }>;
	/** Decoded text that is none of the above. */
	texts: string[];
	/** Labelled lines used only by the local checks, never added to the provider prompt. */
	taxLines: string[];
}

export function emptyQrFacts(): QrFacts {
	return {
		names: [],
		readings: [],
		roles: [],
		emails: [],
		phones: [],
		addresses: [],
		links: [],
		texts: [],
		taxLines: [],
	};
}

export function hasQrFacts(facts: QrFacts): boolean {
	return Object.values(facts).some((list) => list.length > 0);
}

const clean = (value: string): string => value.replace(/\s+/g, " ").trim();

function push(list: string[], value: string): void {
	const text = clean(value);
	if (text !== "" && !list.includes(text)) list.push(text);
}

function phoneKind(types: readonly string[]): "mobile" | "phone" | "fax" {
	const lowered = types.map((type) => type.toLowerCase());
	if (lowered.includes("fax")) return "fax";
	if (lowered.includes("cell") || lowered.includes("mobile")) return "mobile";
	return "phone";
}

function vcardName(card: ParsedVCard): string[] {
	const names = card.formattedNames
		.map((entry) => entry.value)
		.filter((name) => name.trim() !== "");
	if (names.length > 0) return names;
	// Without FN the parser synthesizes formattedName in Western order from N.
	if (card.formattedNames.length > 0 && card.formattedName.trim() !== "")
		return [card.formattedName];
	const parts = card.structuredName;
	if (parts === null) return [];
	// The card stores family and given name apart; write them in the order their script reads.
	const cjk =
		/[\p{Script=Han}\p{Script=Hangul}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Bopomofo}]/u.test(
			parts.family + parts.given,
		);
	const name = (
		cjk
			? [parts.prefix, parts.family + parts.given, parts.additional, parts.suffix]
			: [parts.prefix, parts.given, parts.additional, parts.family, parts.suffix]
	)
		.filter((part) => part.trim() !== "")
		.join(" ");
	return name.trim() === "" ? [] : [name];
}

function vcardAddress(address: ParsedVCard["addresses"][number]): string {
	if (address.formattedLabel.trim() !== "") return clean(address.formattedLabel);
	const part = (text: string): string => clean(text);
	const all = [
		address.poBox,
		address.extended,
		address.street,
		address.locality,
		address.region,
		address.postalCode,
		address.country,
	].map(part);
	if (!hasNonLatinScript(all.join(""))) return all.filter((text) => text !== "").join(", ");
	// The code stores an address in parts, smallest first. Chinese, Japanese and Korean addresses
	// are written largest first, after the postal code. The parts themselves are not touched.
	const body = [
		address.country,
		address.region,
		address.locality,
		address.street,
		address.extended,
		address.poBox,
	]
		.map(part)
		.join("");
	return [part(address.postalCode), body].filter((text) => text !== "").join(" ");
}

const SERVICE_KIND: Record<string, ContactKind> = {
	line: "line",
	wechat: "wechat",
	linkedin: "linkedin",
	facebook: "facebook",
	instagram: "instagram",
	whatsapp: "whatsapp",
	telegram: "telegram",
	x: "x",
	web: "website",
};

export type CardCode = QrPayload & { codeId: string };

const onSide = (text: string): Bilingual =>
	hasNonLatinScript(text) ? { local: text, latin: "" } : { local: "", latin: text };

/** Count the same grouped roles and distinct titles that a QR-only draft would contain. */
export function qrIdentities(roles: QrFacts["roles"]): ExtractedIdentity[] {
	const byKey = new Map<string, ExtractedIdentity>();
	for (const role of roles) {
		checkLimit("organization", role.organization.length);
		checkLimit("department", role.department.length);
		checkLimit("title", role.title.length);
		const key = `${matchKey(role.organization)}\n${matchKey(role.department)}`;
		const identity = byKey.get(key) ?? {
			organization: onSide(role.organization),
			organizationKind: "other" as const,
			department: onSide(role.department),
			titles: [],
			contacts: [],
		};
		byKey.set(key, identity);
		const known = identity.titles.some(
			(title) => matchKey(title.local + title.latin) === matchKey(role.title),
		);
		if (role.title !== "" && !known) identity.titles.push(onSide(role.title));
		checkLimit("titles", identity.titles.length);
	}
	checkLimit("identities", byKey.size);
	return [...byKey.values()];
}

export function checkQrLimits(facts: QrFacts) {
	for (const name of facts.names) checkLimit("name", name.length);
	for (const reading of facts.readings) checkLimit("reading", reading.length);
	qrIdentities(facts.roles);
	checkLimit(
		"contacts",
		facts.phones.length + facts.emails.length + facts.links.length + facts.addresses.length,
	);
	for (const phone of facts.phones) {
		checkLimit("value", phone.value.length);
		checkLimit("extension", phone.extension.length);
	}
	for (const value of [...facts.emails, ...facts.addresses]) checkLimit("value", value.length);
	for (const link of facts.links) checkLimit("value", link.url.length);
	checkLimit("otherTexts", facts.taxLines.length);
	for (const line of facts.taxLines) checkLimit("otherText", line.length);
}

/** Commit a code only if the complete proposal fits, including any new conflicts with print. */
export function collectQrFacts(
	payloads: readonly (QrPayload & { codeId?: string })[],
	omitted: OmittedQrCode[] = [],
	checkMerged?: (candidate: QrFacts) => void,
): QrFacts {
	let facts = emptyQrFacts();
	for (const payload of payloads) {
		const codeId = payload.codeId;
		if (payload.kind === "text" && payload.text.length > MAX_QR_TEXT_UNITS) {
			if (codeId) omitted.push({ codeId, reason: "text_too_long", limit: MAX_QR_TEXT_UNITS });
			continue;
		}
		const candidate = structuredClone(facts);
		addCode(candidate, payload);
		try {
			checkQrLimits(candidate);
			checkMerged?.(candidate);
			facts = candidate;
		} catch (error) {
			if (!(error instanceof ReadingLimitError)) throw error;
			if (codeId) omitted.push({ codeId, reason: "field_too_long", ...error.violation });
		}
	}
	return facts;
}

function addCode(facts: QrFacts, payload: QrPayload) {
	const addPhone = (value: string, extension: string, kind: "mobile" | "phone" | "fax") => {
		const text = value.trim();
		const ext = extension.trim();
		if (
			text === "" ||
			facts.phones.some((phone) => phone.value === text && phone.extension === ext)
		)
			return;
		facts.phones.push({ value: text, extension: ext, kind });
	};
	const addRole = (organization: string, department: string, title: string) => {
		const role = {
			organization: clean(organization),
			department: clean(department),
			title: clean(title),
		};
		if (role.organization === "" && role.department === "" && role.title === "") return;
		const known = facts.roles.some(
			(other) =>
				other.organization === role.organization &&
				other.department === role.department &&
				other.title === role.title,
		);
		if (!known) facts.roles.push(role);
	};
	const addLink = (url: string, kind: ContactKind, handle: string) => {
		const text = url.trim();
		if (text === "" || facts.links.some((link) => link.url === text)) return;
		facts.links.push({ url: text, kind, handle: handle.trim() });
	};

	switch (payload.kind) {
		case "vcard":
			for (const card of payload.cards) {
				for (const { value } of card.taxIds) {
					const digits = taxIdDigits(value);
					if (digits) push(facts.taxLines, `${TAX_ID_LABEL}: ${digits}`);
				}
				for (const line of card.note.split(/\r\n?|\n/)) {
					if (printedTaxId(line)) push(facts.taxLines, line);
				}
				for (const name of vcardName(card)) push(facts.names, name);
				push(facts.readings, card.reading);
				{
					// The k-th title goes with the k-th organisation; with a single organisation,
					// every title is a title there.
					const orgs = card.orgs.filter(
						(org) => clean(org.name) !== "" || clean(org.department) !== "",
					);
					const titles = card.titles
						.map((title) => clean(title.value))
						.filter((title) => title !== "");
					const only = orgs.length === 1 ? orgs[0] : undefined;
					for (let index = 0; index < Math.max(orgs.length, titles.length); index++) {
						const org = orgs[index] ?? only;
						addRole(org?.name ?? "", org?.department ?? "", titles[index] ?? "");
					}
				}

				for (const email of card.emails) push(facts.emails, email.value);
				for (const phone of card.phones) {
					addPhone(phone.value, phone.extension, phoneKind(phone.types));
				}
				for (const address of card.addresses) push(facts.addresses, vcardAddress(address));
				for (const url of card.urls) addLink(url.value, "website", "");
				for (const social of card.socials) {
					addLink(
						social.uri !== "" ? social.uri : social.value,
						SERVICE_KIND[social.service.toLowerCase()] ?? "other",
						social.value,
					);
				}
			}
			break;
		case "mecard":
			push(facts.names, payload.name);
			push(facts.readings, payload.reading);
			addRole(payload.org, "", "");

			for (const email of payload.emails) push(facts.emails, email);
			for (const phone of payload.phones) addPhone(phone, "", "phone");
			for (const url of payload.urls) addLink(url, "website", "");
			push(facts.addresses, payload.address);
			break;
		case "url":
			addLink(payload.url, SERVICE_KIND[payload.service] ?? "website", payload.handle);
			break;
		case "email":
			push(facts.emails, payload.address);
			break;
		case "phone":
			addPhone(payload.number, "", "phone");
			break;
		case "text":
			push(facts.texts, payload.text);
			break;
	}
}

/** The facts as lines of text for the model, or an empty string when there are none. */
export function describeQrFacts(facts: QrFacts): string {
	const lines: string[] = [];
	const add = (label: string, values: readonly string[]) => {
		for (const value of values) lines.push(`${label}: ${value}`);
	};
	add("name", facts.names);
	add("reading", facts.readings);
	const unique = (values: string[]): string[] =>
		[...new Set(values)].filter((value) => value !== "");
	add("organization", unique(facts.roles.map((role) => role.organization)));
	add("department", unique(facts.roles.map((role) => role.department)));
	add("title", unique(facts.roles.map((role) => role.title)));

	add("email", facts.emails);
	for (const phone of facts.phones) {
		lines.push(
			`${phone.kind}: ${phone.value}${phone.extension === "" ? "" : ` extension ${phone.extension}`}`,
		);
	}
	add("address", facts.addresses);
	for (const link of facts.links) lines.push(`${link.kind}: ${link.url}`);
	add("text", facts.texts);
	return lines.join("\n");
}
