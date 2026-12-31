import {
	type Bilingual,
	hasLatinLetters,
	hasNonLatinScript,
	isEmptyBilingual,
	matchKey,
	normalizeBilingualPlacement,
} from "../../shared/bilingual.ts";
import { AppError } from "../../shared/errors.ts";
import {
	type CardExtraction,
	CHECK_REASONS,
	cardExtractionSchema,
	checkReason,
	draftFromExtraction,
	type ExtractedContact,
	type ExtractedIdentity,
	type ExtractedTag,
	type OmittedQrCode,
	parseFieldPath,
	type StoredExtraction,
} from "../../shared/extraction.ts";
import { splitExtension } from "../../shared/phone.ts";
import {
	checkTaxId,
	cleanTaxId,
	isTaxId,
	isTaxLabel,
	printedTaxId,
	TAX_ID_LABEL,
	taxIdContact,
	taxIdDigits,
} from "../../shared/tax-id.ts";
import { DESCRIPTIVE_TAG_CATEGORIES, PHONE_KINDS, type TagCategory } from "../../shared/vocab.ts";
import { checkLimit, LIMITS, ReadingLimitError } from "./limits.ts";
import {
	type CardCode,
	checkQrLimits,
	collectQrFacts,
	emptyQrFacts,
	type QrFacts,
	qrIdentities,
} from "./qr.ts";

/**
 * Turns a model's answer into a reading the rest of the product can rely on.
 *
 * The rules here never change what a card says. They put text on the side its script belongs to,
 * drop empty and repeated entries, keep the list of doubted values pointing at the right values
 * after that tidying, and add doubts of their own where a value cannot be what its kind claims
 * (an email address without "@").
 *
 * A QR code printed on the card is decoded exactly, so it is used as a check on the reading of the
 * print. Where the two agree, a doubt the model had is settled. Where they nearly agree, the
 * owner is asked, with both values in view. What only the code carries is added and labelled as
 * coming from the code. Nothing is guessed.
 */

type Holder = Record<string, unknown>;

const TAG_CATEGORIES_FROM_CARD: readonly TagCategory[] = DESCRIPTIVE_TAG_CATEGORIES;

const isHolder = (value: unknown): value is Holder =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** One line, single spaces. */
const oneLine = (text: string): string => text.replace(/\s+/gu, " ").trim();

// Scripts written without spaces between words, and the punctuation that goes with them.
const UNSPACED =
	/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Bopomofo}\p{Script=Thai}\u3000-\u303f\uff00-\uffef]/u;

/**
 * As `oneLine`, for text that a card may break over lines: a break next to a Chinese or Japanese
 * character is layout and disappears; any other break becomes one space.
 */
function joinLines(text: string): string {
	let joined = "";
	for (const line of text.split(/[\r\n\u2028\u2029]+/u).map(oneLine)) {
		if (line === "") continue;
		if (joined === "") {
			joined = line;
			continue;
		}
		const before = Array.from(joined).at(-1) ?? "";
		const after = Array.from(line)[0] ?? "";
		joined += UNSPACED.test(before) || UNSPACED.test(after) ? line : ` ${line}`;
	}
	return joined;
}

/**
 * Which values are in doubt, and why. A doubt is attached to the object that holds the value, not
 * to a path, so it stays with its value while entries are dropped, merged and reordered.
 */
function createDoubts() {
	const byHolder = new Map<Holder, Map<string, string>>();
	const add = (holder: Holder, key: string, reason: string): void => {
		const keys = byHolder.get(holder) ?? new Map<string, string>();
		byHolder.set(holder, keys);
		if (!keys.has(key)) keys.set(key, reason);
	};
	return {
		/** Adds a doubt unless the value is already doubted. */
		add,
		/** Adds a doubt, replacing the reason given before. */
		set(holder: Holder, key: string, reason: string): void {
			byHolder.get(holder)?.delete(key);
			add(holder, key, reason);
		},
		reason: (holder: Holder, key: string): string | undefined => byHolder.get(holder)?.get(key),
		touches: (holder: Holder): boolean => (byHolder.get(holder)?.size ?? 0) > 0,
		clear(holder: Holder, key: string): void {
			byHolder.get(holder)?.delete(key);
		},
		/** The value moved to another key of the same object. */
		move(holder: Holder, from: string, to: string): void {
			const keys = byHolder.get(holder);
			const reason = keys?.get(from);
			if (keys === undefined || reason === undefined) return;
			keys.delete(from);
			if (!keys.has(to)) keys.set(to, reason);
		},
		/** `from` was folded into `to`, which holds the same values. */
		adopt(from: Holder, to: Holder): void {
			for (const [key, reason] of byHolder.get(from) ?? []) add(to, key, reason);
			byHolder.delete(from);
		},
	};
}
type Doubts = ReturnType<typeof createDoubts>;

/** The value a path points at, as the object that holds it and the key inside that object. */
function locate(root: unknown, path: string): Array<{ holder: Holder; key: string }> {
	const steps = parseFieldPath(path);
	if (steps === null) return [];
	let current: unknown = root;
	let holder: Holder | null = null;
	let key = "";
	for (const step of steps) {
		if (typeof step === "number") {
			if (!Array.isArray(current)) return [];
			current = current[step];
			holder = null;
		} else {
			if (!isHolder(current)) return [];
			holder = current;
			key = step;
			current = current[step];
		}
	}
	if (typeof current === "string") return holder === null ? [] : [{ holder, key }];
	// A model sometimes doubts a whole name or a whole contact rather than one side of it.
	if (!isHolder(current)) return [];
	const whole = current;
	if (typeof whole.local === "string" && typeof whole.latin === "string") {
		const sides = ["local", "latin"].filter((side) => whole[side] !== "");
		return (sides.length === 0 ? ["local"] : sides).map((side) => ({ holder: whole, key: side }));
	}
	if (typeof whole.value === "string") {
		const side = whole.value === "" && whole.valueLatin !== "" ? "valueLatin" : "value";
		return [{ holder: whole, key: side }];
	}
	return [];
}

function cleanBilingual(
	value: Bilingual,
	doubts: Doubts,
	field: "name" | "organization" | "department" | "title",
): void {
	const before = {
		local: joinLines(value.local),
		latin: joinLines(value.latin),
	};
	const after = normalizeBilingualPlacement(before);
	checkLimit(field, Math.max(after.local.length, after.latin.length));
	if (after.local !== before.local) {
		// The text changed sides; a doubt about it moves with it.
		const from = before.local !== "" ? "local" : "latin";
		doubts.move(value, from, from === "local" ? "latin" : "local");
	}
	value.local = after.local;
	value.latin = after.latin;
}

const EMAIL = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;
const WEB = /^(https?:\/\/)?([A-Za-z0-9-]+\.)+[A-Za-z]{2,}(:\d+)?([/?#]\S*)?$/;
const digitsOf = (text: string): string => text.replace(/\D/g, "");
const isPhone = (contact: ExtractedContact): boolean => PHONE_KINDS.includes(contact.kind);

function cleanContact(contact: ExtractedContact, doubts: Doubts): void {
	contact.label = oneLine(contact.label);
	checkLimit("label", contact.label.length);

	if (contact.kind === "address") {
		let value = joinLines(contact.value);
		let latin = joinLines(contact.valueLatin);
		// An address belongs on the side of its script. One that contains Chinese is the local one,
		// even with a "5F" in it.
		if (latin === "" && value !== "" && !hasNonLatinScript(value) && hasLatinLetters(value)) {
			[value, latin] = ["", value];
			doubts.move(contact, "value", "valueLatin");
		} else if (value === "" && hasNonLatinScript(latin)) {
			[value, latin] = [latin, ""];
			doubts.move(contact, "valueLatin", "value");
		}
		contact.value = value;
		contact.valueLatin = latin;
		contact.extension = "";
		return;
	}

	let value = oneLine(contact.value);
	if (value === "") {
		// Only an address has a second side; anything put there belongs in the value.
		value = oneLine(contact.valueLatin);
		doubts.move(contact, "valueLatin", "value");
	}
	contact.valueLatin = "";

	// A reading may file the number as a detail under whichever label the card prints.
	if (contact.kind === "other" && isTaxLabel(contact.label) && taxIdDigits(value))
		contact.label = TAX_ID_LABEL;
	// The kind follows from the value when the value leaves no doubt about it.
	if (isTaxId(contact)) value = cleanTaxId(value);
	else if (contact.kind !== "email" && EMAIL.test(value)) contact.kind = "email";
	else if (contact.kind === "email" && !value.includes("@") && WEB.test(value)) {
		contact.kind = "website";
	}

	let extension = "";
	if (isPhone(contact)) {
		extension = digitsOf(contact.extension.normalize("NFKC"));
		if (extension === "") {
			// The extension was left inside the number: it moves to its own field, unchanged.
			const split = splitExtension(value);
			if (split.extension !== "") {
				value = split.number;
				extension = split.extension;
			}
		}
	}
	contact.extension = extension;
	contact.value = value;
}

function contactKey(contact: ExtractedContact): string {
	if (isTaxId(contact)) return `tax:${contact.value}`;
	if (contact.kind === "email") return `email:${contact.value.toLowerCase()}`;
	if (isPhone(contact)) return `tel:${digitsOf(contact.value)}:${contact.extension}`;
	if (contact.kind === "address") {
		return `address:${matchKey(contact.value)}\n${matchKey(contact.valueLatin)}`;
	}
	return `${contact.kind}:${contact.value.toLowerCase()}`;
}

const isEmptyContact = (contact: ExtractedContact): boolean =>
	contact.value === "" && contact.valueLatin === "";

/**
 * Tidies a list of contact details and drops repeats. `seen` holds what is already listed
 * elsewhere. An empty entry stays only if a doubt points at it: that is how a model reports a
 * value it can see but cannot read.
 */
function cleanContacts(
	contacts: ExtractedContact[],
	doubts: Doubts,
	seen: Map<string, ExtractedContact>,
): ExtractedContact[] {
	const kept: ExtractedContact[] = [];
	for (const contact of contacts) {
		cleanContact(contact, doubts);
		checkLimit("value", Math.max(contact.value.length, contact.valueLatin.length));
		checkLimit("extension", contact.extension.length);
		if (isEmptyContact(contact)) {
			if (doubts.touches(contact)) kept.push(contact);
			continue;
		}
		const key = contactKey(contact);
		const first = seen.get(key);
		if (first !== undefined) {
			doubts.adopt(contact, first);
			continue;
		}
		seen.set(key, contact);
		kept.push(contact);
	}
	return kept;
}

function cleanTitles(titles: Bilingual[], doubts: Doubts): Bilingual[] {
	const seen = new Map<string, Bilingual>();
	const kept: Bilingual[] = [];
	for (const title of titles) {
		cleanBilingual(title, doubts, "title");
		if (isEmptyBilingual(title)) {
			if (doubts.touches(title)) kept.push(title);
			continue;
		}
		const key = `${matchKey(title.local)}\n${matchKey(title.latin)}`;
		const first = seen.get(key);
		if (first !== undefined) {
			doubts.adopt(title, first);
			continue;
		}
		seen.set(key, title);
		kept.push(title);
	}
	return kept;
}

/** Two entries for the same organisation and department are one role: their lists are joined. */
function foldRepeatedIdentities(
	identities: ExtractedIdentity[],
	doubts: Doubts,
): ExtractedIdentity[] {
	const byKey = new Map<string, ExtractedIdentity>();
	const kept: ExtractedIdentity[] = [];
	for (const identity of identities) {
		const key = [
			identity.organization.local,
			identity.organization.latin,
			identity.department.local,
			identity.department.latin,
		]
			.map(matchKey)
			.join("\n");
		const first = byKey.get(key);
		if (first === undefined) {
			byKey.set(key, identity);
			kept.push(identity);
			continue;
		}
		doubts.adopt(identity.organization, first.organization);
		doubts.adopt(identity.department, first.department);
		if (first.organizationKind === "other") first.organizationKind = identity.organizationKind;
		first.titles.push(...identity.titles);
		first.contacts.push(...identity.contacts);
	}
	return kept;
}

function implausible(contact: ExtractedContact): string | null {
	if (contact.value === "") return null;
	if (isTaxId(contact))
		return checkTaxId(contact.value) === "ok" ? null : CHECK_REASONS.invalidTaxId;
	if (contact.kind === "email") {
		return EMAIL.test(contact.value) ? null : CHECK_REASONS.invalidEmail;
	}
	if (contact.kind === "website") return WEB.test(contact.value) ? null : CHECK_REASONS.invalidUrl;
	if (isPhone(contact)) {
		const digits = digitsOf(contact.value.normalize("NFKC")).length;
		const strange = /[^\d\s()+\-.#*~/]/.test(contact.value.normalize("NFKC"));
		return digits >= 5 && digits <= 17 && !strange ? null : CHECK_REASONS.invalidPhone;
	}
	return null;
}

/** Levenshtein distance, stopping early once it exceeds `limit`. */
function editDistance(a: string, b: string, limit: number): number {
	if (Math.abs(a.length - b.length) > limit) return limit + 1;
	let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
	for (let i = 1; i <= a.length; i++) {
		const current = [i];
		let rowBest = i;
		for (let j = 1; j <= b.length; j++) {
			const cost = a[i - 1] === b[j - 1] ? 0 : 1;
			const value = Math.min(
				(previous[j] ?? 0) + 1,
				(current[j - 1] ?? 0) + 1,
				(previous[j - 1] ?? 0) + cost,
			);
			current.push(value);
			rowBest = Math.min(rowBest, value);
		}
		if (rowBest > limit) return limit + 1;
		previous = current;
	}
	return previous[b.length] ?? limit + 1;
}

/** A misreading is a character or two; anything shorter than this is too short to tell. */
const NEAR_MIN_LENGTH = 8;
const isNear = (a: string, b: string): boolean =>
	Math.min(a.length, b.length) >= NEAR_MIN_LENGTH && a !== b && editDistance(a, b, 2) <= 2;

/** A web address as host and the rest, without scheme, `www.` or a trailing slash. */
function webParts(url: string): { host: string; rest: string } {
	const bare = url
		.trim()
		.toLowerCase()
		.replace(/^https?:\/\//, "")
		.replace(/^www\./, "");
	const cut = bare.search(/[/?#]/);
	const host = cut === -1 ? bare : bare.slice(0, cut);
	return { host, rest: (cut === -1 ? "" : bare.slice(cut)).replace(/\/+$/, "") };
}

const phoneDigits = (value: string): string => digitsOf(value.normalize("NFKC")).replace(/^0+/, "");

/** Whether two phone numbers are the same line, allowing for a country code on one of them. */
function samePhone(a: string, b: string): boolean {
	const left = phoneDigits(a);
	const right = phoneDigits(b);
	const [short, long] = left.length <= right.length ? [left, right] : [right, left];
	return short.length >= 7 && long.endsWith(short);
}

/** Whether two phone numbers differ in exactly one digit, compared from the end. */
function nearPhone(a: string, b: string): boolean {
	const left = phoneDigits(a);
	const right = phoneDigits(b);
	const size = Math.min(left.length, right.length);
	if (size < 7) return false;
	let differences = 0;
	for (let offset = 1; offset <= size; offset++) {
		if (left[left.length - offset] !== right[right.length - offset]) differences += 1;
	}
	return differences === 1;
}

const nameWords = (text: string): string[] =>
	text
		.normalize("NFKC")
		.toLowerCase()
		.split(/[\s\p{P}\p{S}]+/u)
		.filter((word) => word !== "");

/**
 * Whether a name read from the print and a name in the code can be the same name. Codes often
 * carry more than the print ("王大明 David Wang", a middle initial) or order the parts differently,
 * so one containing the other counts as agreement.
 */
function namesAgree(read: string, code: string): boolean {
	const a = matchKey(read);
	const b = matchKey(code);
	if (a === "" || b === "" || a.includes(b) || b.includes(a)) return true;
	const left = new Set(nameWords(read));
	const right = new Set(nameWords(code));
	const [small, large] = left.size <= right.size ? [left, right] : [right, left];
	return small.size > 0 && [...small].every((word) => large.has(word));
}

/** Track printed and added contacts by reference as each kind of QR fact is applied. */
function qrContactMatches(x: CardExtraction, doubts: Doubts) {
	/** Contact details taken from the code. They are exact, so they are not checked again. */
	const fromCode = new Set<ExtractedContact>();
	/** Printed values the code confirmed or replaced; each can answer for one value in the code. */
	const settled = new Set<ExtractedContact>();
	const printed = (): ExtractedContact[] =>
		[...x.identities.flatMap((identity) => identity.contacts), ...x.sharedContacts].filter(
			(contact) => !fromCode.has(contact),
		);
	const open = (kinds: (contact: ExtractedContact) => boolean): ExtractedContact[] =>
		printed().filter((contact) => kinds(contact) && !settled.has(contact));
	// Which organisation a value that only the code carries belongs to is not something the code
	// says, so it is listed with the details that belong to no single organisation.
	const append = (kind: ExtractedContact["kind"], value: string, extension = "") => {
		const contact: ExtractedContact = {
			kind,
			label: "QR",
			value: kind === "address" && !hasNonLatinScript(value) ? "" : value,
			valueLatin: kind === "address" && !hasNonLatinScript(value) ? value : "",
			extension: digitsOf(extension),
		};
		const key = contactKey(contact);
		if ([...fromCode].some((other) => contactKey(other) === key)) return;
		x.sharedContacts.push(contact);
		fromCode.add(contact);
	};
	const confirm = (contact: ExtractedContact) => {
		doubts.clear(contact, "value");
		settled.add(contact);
	};
	const replace = (contact: ExtractedContact, value: string) => {
		doubts.set(contact, "value", checkReason(CHECK_REASONS.qrReplaced, contact.value));
		contact.value = value;
		settled.add(contact);
	};
	const flagMismatch = (contact: ExtractedContact, value: string) => {
		doubts.set(contact, "value", checkReason(CHECK_REASONS.qrMismatch, value));
		settled.add(contact);
	};
	return { printed, open, confirm, replace, flagMismatch, append, fromCode };
}

type QrContactMatches = ReturnType<typeof qrContactMatches>;

function applyQrEmails(
	{ printed, open, confirm, replace, append }: QrContactMatches,
	emails: QrFacts["emails"],
) {
	for (const email of emails) {
		const target = email.toLowerCase();
		const printedEmails = printed().filter((contact) => contact.kind === "email");
		const exact = printedEmails.find((contact) => contact.value.toLowerCase() === target);
		if (exact !== undefined) {
			confirm(exact);
			continue;
		}
		const near = open((contact) => contact.kind === "email").find((contact) =>
			isNear(contact.value.toLowerCase(), target),
		);
		if (near === undefined) {
			append("email", email);
			continue;
		}
		// Two addresses a character apart on one card: the print was misread. The exact one is
		// kept and the owner is shown what the print was read as.
		replace(near, email);
	}
}

function applyQrPhones(
	{ printed, open, confirm, flagMismatch, append }: QrContactMatches,
	phones: QrFacts["phones"],
) {
	for (const phone of phones) {
		const exact = printed().find(
			(contact) => isPhone(contact) && samePhone(contact.value, phone.value),
		);
		if (exact !== undefined) {
			confirm(exact);
			continue;
		}
		// A direct line and a switchboard, or a phone and a fax, often differ in one digit, so a
		// near miss may be a misreading or a second number. Both are kept and the owner is asked.
		const near = open(
			(contact) => isPhone(contact) && (contact.kind === "fax") === (phone.kind === "fax"),
		).find((contact) => nearPhone(contact.value, phone.value));
		if (near !== undefined) flagMismatch(near, phone.value);
		append(phone.kind, phone.value, phone.extension);
	}
}

function applyQrLinks(
	{ printed, open, confirm, replace, append }: QrContactMatches,
	links: QrFacts["links"],
) {
	for (const link of links) {
		const target = webParts(link.url);
		const handle = link.handle.toLowerCase().replace(/^@/, "");
		const sameKind = (contact: ExtractedContact) => contact.kind === link.kind;
		const exact = printed()
			.filter(sameKind)
			.find((contact) => {
				const parts = webParts(contact.value);
				if (parts.host === target.host && parts.rest === target.rest) return true;
				return handle !== "" && contact.value.toLowerCase().replace(/^@/, "") === handle;
			});
		if (exact !== undefined) {
			confirm(exact);
			continue;
		}
		// Only a host that is a character or two off is a misreading; a different page of the
		// same site is a different link.
		const near =
			link.kind === "website"
				? open(sameKind).find((contact) => {
						const parts = webParts(contact.value);
						return parts.rest === target.rest && isNear(parts.host, target.host);
					})
				: undefined;
		if (near === undefined) {
			append(link.kind, link.url);
			continue;
		}
		replace(near, link.url);
	}
}

function applyQrAddresses({ printed, append }: QrContactMatches, addresses: QrFacts["addresses"]) {
	if (!printed().some((contact) => contact.kind === "address")) {
		for (const address of addresses) append("address", address);
	}
}

function applyQrNames(x: CardExtraction, qr: QrFacts, doubts: Doubts) {
	// A code on a company's card may name the company where a person's name would go.
	const organizationKeys = new Set(
		[
			...qr.roles.map((role) => role.organization),
			...x.identities.flatMap((identity) => [
				identity.organization.local,
				identity.organization.latin,
			]),
		]
			.map(matchKey)
			.filter((key) => key !== ""),
	);
	const personNames = qr.names.filter((name) => !organizationKeys.has(matchKey(name)));
	for (const side of ["local", "latin"] as const) {
		const inScript = side === "local" ? hasNonLatinScript : hasLatinLetters;
		const otherScript = side === "local" ? hasLatinLetters : hasNonLatinScript;
		const relevant = personNames.filter(inScript);
		const read = x.person.name[side];
		if (relevant.length === 0) continue;
		if (read === "") {
			// The print does not show the name in this script, or it could not be read; the code does.
			const pure = relevant.find((name) => !otherScript(name));
			if (pure !== undefined) {
				x.person.name[side] = pure;
				doubts.clear(x.person.name, side);
			}
		} else if (relevant.some((name) => namesAgree(read, name))) {
			doubts.clear(x.person.name, side);
		} else {
			doubts.set(x.person.name, side, checkReason(CHECK_REASONS.qrMismatch, relevant[0]));
		}
	}
	if (x.person.reading === "" && qr.readings[0] !== undefined) {
		x.person.reading = qr.readings[0];
	}
}

function applyQrRoles(x: CardExtraction, roles: QrFacts["roles"], fromCode: Set<ExtractedContact>) {
	// Organisations and titles from the code are used only when the reading found none at all:
	// which printed organisation a title in the code belongs to is not something the code says.
	if (x.identities.length === 0 && roles.length > 0) {
		x.identities = qrIdentities(roles);
		const only = x.identities.length === 1 ? x.identities[0] : undefined;
		if (only !== undefined) {
			// One code, one organisation: what the code lists is that organisation's.
			only.contacts = x.sharedContacts.filter((contact) => fromCode.has(contact));
			x.sharedContacts = x.sharedContacts.filter((contact) => !fromCode.has(contact));
		}
	}
}

/** Checks the reading against the card's own QR code, and adds what only the code carries. */
function applyQrFacts(x: CardExtraction, qr: QrFacts, doubts: Doubts): Set<ExtractedContact> {
	const matches = qrContactMatches(x, doubts);
	applyQrEmails(matches, qr.emails);
	applyQrPhones(matches, qr.phones);
	applyQrLinks(matches, qr.links);
	applyQrAddresses(matches, qr.addresses);
	applyQrNames(x, qr, doubts);
	applyQrRoles(x, qr.roles, matches.fromCode);
	return matches.fromCode;
}

/** Suggestions are optional: skip invalid tags and offer at most eight complete ones. */
function cleanTags(tags: ExtractedTag[]): ExtractedTag[] {
	const seen = new Set<string>();
	const kept: ExtractedTag[] = [];
	for (const tag of tags) {
		const name = oneLine(tag.name);
		if (name.length > LIMITS.tag || !TAG_CATEGORIES_FROM_CARD.includes(tag.category)) continue;
		const folded = matchKey(name);
		if (!folded) continue;
		const key = `${tag.category}\n${folded}`;
		if (seen.has(key)) continue;
		seen.add(key);
		kept.push({ name, category: tag.category });
		if (kept.length === LIMITS.tags) break;
	}
	return kept;
}

/** Writes the doubts back as paths into the tidied reading, in reading order. */
function rebuildUncertain(x: CardExtraction, doubts: Doubts): CardExtraction["uncertain"] {
	const out: CardExtraction["uncertain"] = [];
	const visit = (node: unknown, path: string) => {
		if (Array.isArray(node)) {
			node.forEach((entry, index) => {
				visit(entry, `${path}[${index}]`);
			});
			return;
		}
		if (!isHolder(node)) return;
		for (const [key, value] of Object.entries(node)) {
			const here = path === "" ? key : `${path}.${key}`;
			if (typeof value !== "string") visit(value, here);
			else {
				const reason = doubts.reason(node, key);
				if (reason !== undefined) out.push({ path: here, reason });
			}
		}
	};
	visit({ person: x.person, identities: x.identities, sharedContacts: x.sharedContacts }, "");
	return out;
}

/** Only a single role can own a number printed outside the structured details. */
function assignTaxIds(x: CardExtraction, doubts: Doubts) {
	const role = x.identities.length === 1 ? x.identities[0] : undefined;
	const conflicts: CardExtraction["uncertain"] = [];
	if (!role) return conflicts;
	let first = role.contacts.find(isTaxId);
	const kept: string[] = [];
	for (const line of x.otherText) {
		const value = printedTaxId(line);
		if (value && first) {
			if (first.value === value) continue;
			const reason = CHECK_REASONS.conflictingTaxIds;
			doubts.set(first, "value", reason);
			conflicts.push({ path: `otherText[${kept.length}]`, reason });
		} else if (value && role.contacts.length < LIMITS.contacts) {
			first = taxIdContact(value);
			role.contacts.push(first);
			continue;
		}
		kept.push(line);
	}
	x.otherText = kept;
	return conflicts;
}

export function finishExtraction(
	raw: unknown,
	options: { qr?: QrFacts; codes?: readonly CardCode[] } = {},
): StoredExtraction {
	const parsed = cardExtractionSchema.safeParse(raw);
	if (!parsed.success) {
		throw new AppError("upstream_failed", "The model's answer does not have the expected shape", {
			cause: parsed.error,
			details: {
				reason: "malformed",
				issues: parsed.error.issues.slice(0, 5).map((issue) => ({
					path: issue.path.join("."),
					message: issue.message,
				})),
			},
		});
	}
	// A code cannot rescue an over-limit model answer. Try each complete addition against the
	// same original answer so a rejected code cannot leave replacements or cleared doubts behind.
	let result = normalize(parsed.data, emptyQrFacts());
	if (options.codes) {
		const omittedQrCodes: OmittedQrCode[] = [];
		collectQrFacts(options.codes, omittedQrCodes, (candidate) => {
			result = normalize(parsed.data, candidate);
		});
		if (omittedQrCodes.length) return { ...result, omittedQrCodes };
	} else if (options.qr) {
		// Callers without code IDs (including local reset) supply one bundle of facts.
		try {
			checkQrLimits(options.qr);
			result = normalize(parsed.data, options.qr);
		} catch (error) {
			if (!(error instanceof ReadingLimitError)) throw error;
		}
	}
	return result;
}

function normalize(input: CardExtraction, qr: QrFacts): CardExtraction {
	const x = structuredClone(input);

	const doubts = createDoubts();
	checkLimit("uncertain", x.uncertain.length);
	for (const item of x.uncertain) {
		// A reason that starts with "@" is one of the server's own; a model does not get to write one.
		const reason = oneLine(item.reason).replace(/^@+/, "");
		checkLimit("reason", reason.length);
		for (const target of locate(x, item.path)) doubts.add(target.holder, target.key, reason);
	}

	cleanBilingual(x.person.name, doubts, "name");
	x.person.reading = oneLine(x.person.reading);
	checkLimit("reading", x.person.reading.length);

	for (const identity of x.identities) {
		cleanBilingual(identity.organization, doubts, "organization");
		cleanBilingual(identity.department, doubts, "department");
	}
	x.identities = foldRepeatedIdentities(x.identities, doubts);
	const inIdentities = new Map<string, ExtractedContact>();
	for (const identity of x.identities) {
		identity.titles = cleanTitles(identity.titles, doubts);
		// The same number may serve two organisations, so repeats are dropped within one only.
		const seen = new Map<string, ExtractedContact>();
		identity.contacts = cleanContacts(identity.contacts, doubts, seen);
		for (const [key, contact] of seen) if (!inIdentities.has(key)) inIdentities.set(key, contact);
	}
	x.sharedContacts = cleanContacts(x.sharedContacts, doubts, inIdentities);
	x.identities = x.identities.filter(
		(identity) =>
			!isEmptyBilingual(identity.organization) ||
			!isEmptyBilingual(identity.department) ||
			identity.titles.length > 0 ||
			identity.contacts.length > 0 ||
			doubts.touches(identity.organization) ||
			doubts.touches(identity.department),
	);

	const fromCode = applyQrFacts(x, qr, doubts);
	checkLimit("identities", x.identities.length);
	for (const identity of x.identities) {
		checkLimit("titles", identity.titles.length);
		checkLimit("contacts", identity.contacts.length);
	}
	checkLimit("contacts", x.sharedContacts.length);

	x.otherText = [
		...new Set([...x.otherText, ...qr.taxLines].map(joinLines).filter((text) => text !== "")),
	];
	checkLimit("otherTexts", x.otherText.length);
	for (const line of x.otherText) checkLimit("otherText", line.length);
	const conflicts = assignTaxIds(x, doubts);
	for (const contact of [
		...x.identities.flatMap((identity) => identity.contacts),
		...x.sharedContacts,
	]) {
		const reason = fromCode.has(contact) ? null : implausible(contact);
		if (reason !== null) doubts.add(contact, "value", reason);
	}

	x.suggestedTags = cleanTags(x.suggestedTags);
	x.languages = [
		...new Set(
			x.languages
				.map((tag) => tag.trim())
				.filter((tag) => /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(tag)),
		),
	];
	checkLimit("languages", x.languages.length);
	x.uncertain = [...rebuildUncertain(x, doubts), ...conflicts];
	checkLimit("uncertain", x.uncertain.length);
	checkLimit("draftBytes", Buffer.byteLength(JSON.stringify(draftFromExtraction(x))));
	return x;
}
