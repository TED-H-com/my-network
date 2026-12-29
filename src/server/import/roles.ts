import {
	type Bilingual,
	bilingual,
	displayText,
	isEmptyBilingual,
} from "../../shared/bilingual.ts";
import type { DraftIdentity } from "../../shared/extraction.ts";
import { ORG_KINDS } from "../../shared/vocab.ts";
import { EXPORT_LABELS, type ExportLabels } from "../export/labels.ts";
import type { CardFields } from "./card-fields.ts";
import {
	byScript,
	dateValue,
	fill,
	hasLocalScript,
	newRole,
	roleHistory,
	titleParts,
} from "./draft.ts";
import type { ImportedContact, ImportedRole } from "./types.ts";

export function alternatives<T extends { group: string; altId: string }>(items: T[]): T[][] {
	const result: T[][] = [];
	const pairs = new Map<string, T[]>();
	for (const item of items) {
		const key = `${item.group.toLowerCase()}.${item.altId}`;
		const pair = item.altId ? pairs.get(key) : undefined;
		if (pair) pair.push(item);
		else {
			const group = [item];
			result.push(group);
			if (item.altId) pairs.set(key, group);
		}
	}
	return result;
}

export function variant(value: string, language: string, complete: boolean): Bilingual {
	if (!complete || !language) return byScript(value);
	return /^en(?:-|$)/i.test(language) ? bilingual("", value) : bilingual(value);
}

export function readRoles(fields: CardFields, contact: ImportedContact) {
	const { card, identities, own } = fields;
	const roles = contact.draft.identities;
	const grouped = new Map<string, DraftIdentity>();
	const history = new Map<DraftIdentity, ImportedRole>();
	function state(role: DraftIdentity) {
		let info = history.get(role);
		if (!info) {
			info = roleHistory();
			history.set(role, info);
		}
		return info;
	}
	const complete = card.version === "4.0" && own;
	const create = (group: string) => {
		const key = group.toLowerCase();
		const role = newRole(false);
		roles.push(role);
		if (complete && key) grouped.set(key, role);
		return role;
	};
	for (const identity of identities) {
		const role = create(identity.group);
		if (identity.params["X-CURRENT"]?.toUpperCase() === "FALSE") state(role).isCurrent = false;
	}
	let preferred: DraftIdentity | undefined;
	for (const orgs of alternatives(card.orgs)) {
		const org = orgs[0];
		if (!org) continue;
		const role = grouped.get(org.group.toLowerCase()) ?? create(org.group);
		if (complete && orgs.some((entry) => !entry.isCurrent)) state(role).isCurrent = false;
		if (org.params.PREF === "1") preferred ??= role;
		for (const entry of orgs) {
			const kind = entry.params["X-ORG-KIND"] ?? entry.params["X-ORGANIZATION-KIND"];
			role.organizationKind =
				ORG_KINDS.find((k) => k === kind?.toLowerCase()) ?? role.organizationKind;
			fill(role.organization, variant(entry.name, entry.language, complete));
			fill(role.department, variant(entry.department, entry.language, complete));
		}
	}
	for (const [index, titles] of alternatives(card.titles).entries()) {
		const first = titles[0];
		if (!first) continue;
		const role =
			complete && first.group
				? (grouped.get(first.group.toLowerCase()) ?? create(first.group))
				: (roles[Math.min(index, roles.length - 1)] ?? create(""));
		const values: Bilingual[] = [];
		for (const entry of titles) {
			const parts = complete ? [entry.value] : titleParts(entry.value, own);
			for (const [i, part] of parts.entries()) {
				const value = values[i] ?? bilingual();
				fill(value, variant(part, entry.language, complete));
				values[i] = value;
			}
		}
		for (const title of values) {
			if (!displayText(title)) continue;
			if (complete && !first.isCurrent) state(role).pastTitles.push(role.titles.length);
			role.titles.push(title);
		}
	}
	if (complete) {
		// The writer defers former titles. Group numbers retain the order of title-only roles.
		const order = new Map(
			[...grouped].map(([key, role]) => [role, Number(/^item(\d+)$/.exec(key)?.[1] ?? Infinity)]),
		);
		roles.sort((a, b) => (order.get(a) ?? Infinity) - (order.get(b) ?? Infinity));
	}
	contact.roles = roles.map(state);
	const primary = complete ? roles.find((r) => state(r).isCurrent) : (preferred ?? roles[0]);
	if (primary) primary.isPrimary = true;
	if (own && card.version === "3.0" && roles.length <= 1) recoverSummary(contact);
	return grouped;
}

const englishFields = [
	["X-COMPANY-ENGLISH-NAME", "organization"],
	["X-DEPARTMENT-ENGLISH", "department"],
	["X-TITLE-ENGLISH", "title"],
] as const;

/**
 * Another program's English company, department and title fill the empty English half of the only
 * role. Read after the card's own role lines and summary, which say how many roles there are.
 */
export function readEnglishRole({ card, extras }: CardFields, contact: ImportedContact) {
	const roles = contact.draft.identities;
	const taken = new Set<string>();
	if (card.orgs.length <= 1 && card.titles.length <= 1 && roles.length <= 1) {
		// Only three keys can be taken. Keep the original order and labels of all other extras.
		for (const [key, field] of englishFields) {
			const text = extras.find((entry) => entry.key === key)?.value.trim();
			if (!text) continue;
			const folded = text.toLowerCase();
			if (extras.some((entry) => entry.key === key && entry.value.trim().toLowerCase() !== folded))
				continue;

			let role = roles[0];
			if (!role) {
				role = newRole(true);
				roles.push(role);
				contact.roles.push(roleHistory());
			}
			// One TITLE can itself list several positions.
			if (field === "title" && role.titles.length > 1) continue;
			const pair = field === "title" ? (role.titles[0] ?? bilingual()) : role[field];
			const latin = pair.latin.trim();
			if (latin && latin.toLowerCase() !== folded) continue;
			if (!latin && pair.local.trim().toLowerCase() !== folded) pair.latin = text;
			if (field === "title" && !role.titles.length) role.titles.push(pair);
			taken.add(key);
		}
	}
	for (const { key, label, value } of extras)
		if (!taken.has(key)) contact.extras.push({ label, value });
}

/**
 * The words an export uses where it must point at a role in text: its organisation, without one
 * its department, without either its titles. In both scripts, since a file does not say which of
 * them it put first.
 */
export function roleNames(role: DraftIdentity, info: ImportedRole | undefined): string[] {
	for (const value of [role.organization, role.department]) {
		if (!isEmptyBilingual(value)) return [value.local, value.latin].filter(Boolean);
	}
	const held = role.titles.filter((_, index) => !info?.pastTitles.includes(index));
	const titles = held.length || info?.isCurrent !== false ? held : role.titles;
	const joined = (first: "local" | "latin", second: "local" | "latin") =>
		titles
			.map((title) => [title[first], title[second]].filter(Boolean).join(" "))
			.filter(Boolean)
			.join(" / ");
	return [...new Set([joined("local", "latin"), joined("latin", "local")])].filter(Boolean);
}

/**
 * "2020-01-01 至 2023-06-30". A side that is not known is "?", and the end of a role still held
 * is the word for the present. Null for anything else, so that it stays readable where it was.
 */
export function readPeriod(text: string, labels: ExportLabels) {
	const parts = text.split(` ${labels.to} `);
	const [from = "", to = ""] = parts;
	const startDate = dateValue(from);
	const endDate = dateValue(to);
	if (
		parts.length !== 2 ||
		(!startDate && from !== "?") ||
		(!endDate && to !== "?" && to !== labels.present) ||
		(!startDate && !endDate)
	)
		return null;
	return { startDate, endDate };
}

// Only the 3.0 owner export reduces several roles to one ORG and a labelled paragraph in the note.
function summaryValue(text: string) {
	// Written "local / latin". Either side may hold the same separator within itself.
	const parts = text.split(" / ");
	const cut = parts.findIndex((part) => !hasLocalScript(part));
	if (cut > 0 && parts.slice(cut).every((part) => !hasLocalScript(part)))
		return bilingual(parts.slice(0, cut).join(" / "), parts.slice(cut).join(" / "));
	return byScript(text);
}

interface Summary {
	roles: DraftIdentity[];
	history: ImportedRole[];
}

/**
 * Reads the text `rolesSummary` writes, in one language's labels. Null when any line of it is
 * something else: text that is only partly a summary is left alone, whole and readable.
 */
function readSummary(
	text: string,
	labels: ExportLabels,
	visible: DraftIdentity | undefined,
): Summary | null {
	const roles: DraftIdentity[] = [];
	const history: ImportedRole[] = [];
	let role: DraftIdentity | undefined;
	let info: ImportedRole | undefined;
	let inRemark = false;
	for (const line of text.split("\n")) {
		const cut = line.indexOf(": ");
		const key = cut < 0 ? "" : line.slice(0, cut);
		const value = cut < 0 ? "" : line.slice(cut + 2);
		if (key === labels.primaryRole || key === labels.otherRole || key === labels.pastRole) {
			inRemark = false;
			role = newRole(key === labels.primaryRole);
			const [org = "", department, ...more] = value.split(" — ");
			// A name that holds the separator itself: which part is the department cannot be told.
			if (more.length) return null;
			// A department with no company occupies the only slot in the summary.
			if (!roles.length && visible && isEmptyBilingual(visible.organization) && !department)
				role.department = summaryValue(org);
			else {
				role.organization = summaryValue(org);
				role.department = summaryValue(department ?? "");
			}
			roles.push(role);
			info = roleHistory();
			info.isCurrent = key !== labels.pastRole;
			history.push(info);
		} else if (!role || !info) {
			return null;
		} else if (inRemark) {
			// Indentation keeps blank lines within a single paragraph. Older exports had none.
			info.note += `\n${line.replace(/^ {4}/, "")}`;
		} else if (
			key === `  ${labels.department}` &&
			isEmptyBilingual(role.organization) &&
			isEmptyBilingual(role.department)
		) {
			role.department = summaryValue(value);
		} else if (key === `  ${labels.note}`) {
			inRemark = true;
			info.note = value;
		} else if (key === `  ${labels.title}` || key === `  ${labels.pastTitle}`) {
			role.titles.push(summaryValue(value));
			if (key === `  ${labels.pastTitle}`) info.pastTitles.push(role.titles.length - 1);
		} else {
			const period = key === `  ${labels.period}` ? readPeriod(value, labels) : null;
			if (!period) return null;
			Object.assign(info, period);
		}
	}
	return roles.length ? { roles, history } : null;
}

/** Whether a summary describes the same main role as the card's own ORG and TITLE lines. */
function agrees(summary: Summary, visible: DraftIdentity | undefined): boolean {
	const first = summary.roles[0];
	if (!first) return false;
	if (!visible) {
		return !(
			first.isPrimary &&
			(!isEmptyBilingual(first.organization) ||
				!isEmptyBilingual(first.department) ||
				first.titles.length !== summary.history[0]?.pastTitles.length)
		);
	}
	// Require agreement with the machine-readable role before using note text.
	if (
		(["local", "latin"] as const).some(
			(script) =>
				visible.organization[script] !== first.organization[script] ||
				visible.department[script] !== first.department[script],
		)
	)
		return false;
	return visible.titles.every((title) =>
		first.titles.some((other) => other.local === title.local && other.latin === title.latin),
	);
}

function recoverSummary(contact: ImportedContact) {
	const visible = contact.draft.identities[0];
	const paragraphs = contact.note.split("\n\n");
	for (let at = paragraphs.length - 1; at >= 0; at--) {
		for (const labels of Object.values(EXPORT_LABELS)) {
			const starts = [labels.primaryRole, labels.otherRole, labels.pastRole].map(
				(label) => `${label}: `,
			);
			// A remark with an empty line in it carries the summary into the paragraphs after it,
			// as far as the last one that names a role.
			const last = paragraphs.findLastIndex((paragraph) =>
				paragraph.split("\n").some((line) => starts.some((start) => line.startsWith(start))),
			);
			for (const end of last > at ? [last, at] : [at]) {
				const text = paragraphs.slice(at, end + 1).join("\n\n");
				const summary = readSummary(text, labels, visible);
				if (!summary || !agrees(summary, visible)) continue;
				contact.draft.identities = summary.roles;
				contact.roles = summary.history;
				// All it said is in the roles now. Left in the note, the next export would write
				// the summary beside it a second time.
				paragraphs.splice(at, end + 1 - at);
				contact.note = paragraphs.join("\n\n");
				return;
			}
		}
	}
}
