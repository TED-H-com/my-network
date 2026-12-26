import { type Bilingual, hasNonLatinScript } from "../../shared/bilingual.ts";
import { type CardExtraction, parseFieldPath, readFieldPath } from "../../shared/extraction.ts";
import { splitExtension } from "../../shared/phone.ts";
import { PHONE_KINDS } from "../../shared/vocab.ts";
import type { ExpectedCard } from "./load.ts";

export type FactGroup =
	| "name"
	| "organization"
	| "department"
	| "title"
	| "phone"
	| "email"
	| "address"
	| "other_contact";
export type FactOutcome = "correct" | "wrong_side" | "missing" | "extra";

export interface ScoredFact {
	group: FactGroup;
	side: "local" | "latin" | null;
	expected: string | null;
	actual: string | null;
	outcome: FactOutcome;
}

export interface CardScore {
	facts: ScoredFact[];
	titlePairs: { expected: number; correct: number };
	contactPairs: { expected: number; correct: number };
	identities: { expected: number; actual: number };
	uncertain: { marked: number; justified: number };
}

interface Fact {
	group: FactGroup;
	side: ScoredFact["side"];
	value: string;
	key: string;
	path: string;
	organization: Bilingual | null;
}

// Determine script from the print, since a reading may have put it on the wrong side.
function textKey(value: string, address = false): string {
	const text = value.normalize("NFKC").trim();
	if (hasNonLatinScript(text)) return text.replace(/\s+/gu, "");
	if (address) return text.toLowerCase().replace(/[\s,]+/gu, "");
	return text.toLowerCase().replace(/\s+/gu, " ").replace(/\.$/u, "");
}

type Contact = ExpectedCard["sharedContacts"][number];

function contactKey(contact: Contact): { group: FactGroup; key: string } {
	const { kind } = contact;
	const value = contact.value.normalize("NFKC").trim();
	if (PHONE_KINDS.includes(kind)) {
		const { number, extension } = splitExtension(value);
		const digits = number.replace(/\D/g, "");
		const main = digits ? (number.startsWith("+") ? "+" : "") + digits : number;
		const ext = contact.extension.normalize("NFKC").trim() || extension;
		return { group: "phone", key: JSON.stringify([kind, main, ext]) };
	}
	if (kind === "email") return { group: "email", key: value.toLowerCase() };
	const key =
		kind === "website"
			? value
					.toLowerCase()
					.replace(/^[a-z][a-z0-9+.-]*:\/\//, "")
					.replace(/^www\./, "")
					.replace(/\/$/, "")
			: textKey(value);
	return { group: "other_contact", key: `${kind}:${key}` };
}

function collect(card: ExpectedCard): Fact[] {
	const facts: Fact[] = [];
	function addText(
		group: FactGroup,
		text: Bilingual,
		path: string,
		organization: Bilingual | null = null,
	) {
		for (const side of ["local", "latin"] as const) {
			const value = text[side];
			if (!value.trim()) continue;
			const field = group === "address" ? (side === "local" ? "value" : "valueLatin") : side;
			facts.push({
				group,
				side,
				value,
				key: textKey(value, group === "address"),
				path: `${path}.${field}`,
				organization,
			});
		}
	}
	function addContacts(contacts: Contact[], base: string, organization: Bilingual | null) {
		for (const [i, contact] of contacts.entries()) {
			const path = `${base}[${i}]`;
			if (contact.kind === "address") {
				addText("address", { local: contact.value, latin: contact.valueLatin }, path, organization);
			} else if (contact.value.trim()) {
				const { group, key } = contactKey(contact);
				const value =
					group === "phone" && contact.extension.trim()
						? `${contact.value} ext. ${contact.extension}`
						: contact.value;
				facts.push({ group, side: null, value, key, path: `${path}.value`, organization });
			}
		}
	}

	addText("name", card.person.name, "person.name");
	for (const [i, identity] of card.identities.entries()) {
		const base = `identities[${i}]`;
		addText("organization", identity.organization, `${base}.organization`);
		addText("department", identity.department, `${base}.department`);
		const local = textKey(identity.organization.local);
		const latin = textKey(identity.organization.latin);
		const organization = local || latin ? { local, latin } : null;
		for (const [j, title] of identity.titles.entries()) {
			addText("title", title, `${base}.titles[${j}]`, organization);
		}
		addContacts(identity.contacts, `${base}.contacts`, organization);
	}
	addContacts(card.sharedContacts, "sharedContacts", null);
	return facts;
}

function sameValue(a: Fact, b: Fact): boolean {
	return a.group === b.group && a.key === b.key;
}

function sameOrganization(a: Bilingual | null, b: Bilingual | null): boolean {
	if (!a || !b) return false;
	return (a.local !== "" && a.local === b.local) || (a.latin !== "" && a.latin === b.latin);
}

// A bilingual organization can match two different readings by different sides. Reassign
// an earlier match if that lets another pair count, without ever reusing a printed value.
function countPairs(expected: Fact[], actual: Fact[], kind: "title" | "contact") {
	const paired = (fact: Fact) =>
		fact.organization !== null &&
		(kind === "title" ? fact.group === "title" : fact.group !== "title");
	const wanted = expected.filter(paired);
	const candidates = actual.filter(paired);
	const matches = new Map<Fact, Fact>();
	function attach(fact: Fact, visited: Set<Fact>): boolean {
		for (const candidate of candidates) {
			if (
				visited.has(candidate) ||
				fact.side !== candidate.side ||
				!sameValue(fact, candidate) ||
				!sameOrganization(fact.organization, candidate.organization)
			)
				continue;
			visited.add(candidate);
			const previous = matches.get(candidate);
			if (!previous || attach(previous, visited)) {
				matches.set(candidate, fact);
				return true;
			}
		}
		return false;
	}
	for (const fact of wanted) attach(fact, new Set());
	return { expected: wanted.length, correct: matches.size };
}

function markError(paths: Set<string>, fact: Fact) {
	paths.add(fact.path);
	if (fact.group === "phone") paths.add(fact.path.replace(/\.value$/, ".extension"));
	if (fact.path.endsWith(".value") || fact.path.endsWith(".valueLatin")) {
		paths.add(fact.path.replace(/\.value(Latin)?$/, ".kind"));
	}
}

/** What kind of value an empty field of a reading would hold. Null for a field that holds no value. */
function emptySlot(
	actual: CardExtraction,
	steps: (string | number)[],
): Pick<Fact, "group" | "side"> | null {
	const field = steps.at(-1);
	const holder = steps.at(-2);
	if (field === "local" || field === "latin") {
		if (holder === "name") return { group: "name", side: field };
		if (holder === "organization") return { group: "organization", side: field };
		if (holder === "department") return { group: "department", side: field };
		if (steps.at(-3) === "titles") return { group: "title", side: field };
		return null;
	}
	if (field !== "value" && field !== "valueLatin") return null;
	const contact =
		steps[0] === "sharedContacts"
			? actual.sharedContacts[Number(steps[1])]
			: actual.identities[Number(steps[1])]?.contacts[Number(steps[3])];
	if (contact === undefined) return null;
	if (contact.kind === "address") {
		return { group: "address", side: field === "value" ? "local" : "latin" };
	}
	if (field === "valueLatin") return null;
	return { group: contactKey({ ...contact, value: "-" }).group, side: null };
}

export function scoreCard(expected: ExpectedCard, actual: CardExtraction): CardScore {
	const wanted = collect(expected);
	const read = collect(actual);
	const remaining = new Set(read);
	const matches = new Map<Fact, Fact>();
	// Reserve every same-side match before allowing a wrong-side match to consume a duplicate.
	for (const sameSide of [true, false]) {
		for (const fact of wanted) {
			if (matches.has(fact)) continue;
			for (const candidate of remaining) {
				if ((fact.side === candidate.side) === sameSide && sameValue(fact, candidate)) {
					matches.set(fact, candidate);
					remaining.delete(candidate);
					break;
				}
			}
		}
	}

	const errors = new Set<string>();
	const unread: Fact[] = [];
	const facts: ScoredFact[] = [];
	for (const fact of wanted) {
		const match = matches.get(fact);
		const outcome = !match ? "missing" : match.side === fact.side ? "correct" : "wrong_side";
		facts.push({
			group: fact.group,
			side: fact.side,
			expected: fact.value,
			actual: match?.value ?? null,
			outcome,
		});
		if (match === undefined) unread.push(fact);
		else if (outcome !== "correct") markError(errors, match);
	}
	for (const fact of remaining) {
		facts.push({
			group: fact.group,
			side: fact.side,
			expected: null,
			actual: fact.value,
			outcome: "extra",
		});
		markError(errors, fact);
	}

	const justified = actual.uncertain.filter(({ path }) => {
		const value = readFieldPath(actual, path);
		const steps = parseFieldPath(path);
		if (value === undefined || steps === null) return false;
		if (value.trim() === "") {
			// "Something is printed here that I could not read." A reading lists roles and contact
			// details in its own order, so this is not judged by position: it holds when the card
			// has a value of that kind which the reading lacks. Each such value backs one mark.
			const slot = emptySlot(actual, steps);
			if (slot !== null) {
				const index = unread.findIndex(
					(fact) => fact.group === slot.group && fact.side === slot.side,
				);
				if (index === -1) return false;
				unread.splice(index, 1);
				return true;
			}
		}
		const canonical = steps
			.map((step) => (typeof step === "number" ? `[${step}]` : `.${step}`))
			.join("")
			.slice(1);
		return errors.has(canonical);
	}).length;
	return {
		facts,
		titlePairs: countPairs(wanted, read, "title"),
		contactPairs: countPairs(wanted, read, "contact"),
		identities: { expected: expected.identities.length, actual: actual.identities.length },
		uncertain: { marked: actual.uncertain.length, justified },
	};
}
