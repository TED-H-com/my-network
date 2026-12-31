import type { ReadingDifference } from "../../../shared/api.ts";
import { type Bilingual, bilingual, isEmptyBilingual } from "../../../shared/bilingual.ts";
import type { IdentityEdit, PersonEdit, TitleEdit } from "../../../shared/edit.ts";
import type { CardDraft, DraftIdentity, ExtractedContact } from "../../../shared/extraction.ts";
import { splitExtension } from "../../../shared/phone.ts";
import {
	type ContactKind,
	type OrgKind,
	PHONE_KINDS,
	type TagCategory,
} from "../../../shared/vocab.ts";
import { ApiError } from "../../data/client.ts";
import { newContact, newRole, newTitle } from "../people/model.ts";
import { newRole as newDraftRole, shiftMarks } from "./model.ts";

type Fields = Map<string, string>;
type LinkedRoles = { cardId: string; identityIds: string[] };

function incomplete(): never {
	throw new ApiError("bad_request", "Incomplete reading selection", 400, {
		reason: "reading_selection",
	});
}

// Only selected rows are visited. Keep their original indices until every write has
// landed, including when a deletion and an addition are selected together.
function rows(fields: Fields, list: string) {
	const groups = new Map<number, Fields>();
	const prefix = `${list}[`;
	for (const [path, value] of fields) {
		if (!path.startsWith(prefix)) continue;
		const end = path.indexOf("]");
		const index = Number(path.slice(prefix.length, end));
		const group = groups.get(index) ?? new Map<string, string>();
		group.set(path.slice(end + 2), value);
		groups.set(index, group);
	}
	return [...groups].sort(([a], [b]) => a - b);
}

function both(target: Bilingual, fields: Fields, prefix = "") {
	target.local = fields.get(`${prefix}local`) ?? target.local;
	target.latin = fields.get(`${prefix}latin`) ?? target.latin;
}

function contacts(
	list: ExtractedContact[],
	fields: Fields,
	key: string,
	remove: (index: number) => void,
	confirmed: boolean,
) {
	const active = list.filter((c) => !("status" in c) || c.status === "active");
	const cleared: number[] = [];
	for (const [index, patch] of rows(fields, key)) {
		const current = active[index];
		const kind = (patch.get("kind") ?? current?.kind) as ContactKind | undefined;
		const contact: ExtractedContact =
			current ??
			(confirmed
				? newContact()
				: { kind: "other" as const, label: "", value: "", valueLatin: "", extension: "" });
		contact.label = patch.get("label") ?? contact.label;
		const before = contact.value;
		contact.value = patch.get("value") ?? before;
		contact.valueLatin = patch.get("valueLatin") ?? contact.valueLatin;
		const extension = patch.get("extension");
		// The server also reads an extension from a printed suffix. A number-only
		// choice must neither erase the old extension nor accept a new suffix.
		if (PHONE_KINDS.includes(kind ?? "other") && (extension !== undefined || patch.has("value"))) {
			contact.extension = extension ?? (contact.extension || splitExtension(before).extension);
			const split = splitExtension(contact.value);
			if (split.extension && split.extension !== contact.extension) contact.value = split.number;
		} else contact.extension = extension ?? contact.extension;
		// A blank row would be dropped by PUT person. Do not lose unchecked details.
		if (!contact.value && !contact.valueLatin) {
			if (!current || contact.label || contact.extension) incomplete();
			cleared.push(list.indexOf(current));
		} else {
			if (!kind) incomplete();
			contact.kind = kind;
			if (!current) list.push(contact);
		}
	}
	for (const index of cleared.reverse()) remove(index);
}

export function applyReading(base: CardDraft, selected: ReadingDifference[]): CardDraft;
export function applyReading(
	base: PersonEdit,
	selected: ReadingDifference[],
	linked: LinkedRoles,
): PersonEdit;
export function applyReading(
	base: CardDraft | PersonEdit,
	selected: ReadingDifference[],
	linked?: LinkedRoles,
) {
	const doc = structuredClone(base);
	const draft = "person" in doc ? doc : null;
	const person = "person" in doc ? doc.person : doc;
	const fields = new Map(selected.map(({ path, read }) => [path, read]));
	both(person.name, fields, "person.name.");
	person.reading = fields.get("person.reading") ?? person.reading;
	person.nickname = fields.get("person.nickname") ?? person.nickname;

	function remove(list: unknown[], key: string, index: number) {
		list.splice(index, 1);
		if (draft) draft.uncertain = shiftMarks(draft.uncertain, key, index);
	}
	const shared = "sharedContacts" in doc ? doc.sharedContacts : doc.contacts;
	contacts(shared, fields, "sharedContacts", (i) => remove(shared, "sharedContacts", i), !!linked);

	for (const [index, patch] of rows(fields, "identities")) {
		let role: IdentityEdit | DraftIdentity;
		if ("person" in doc) {
			role = doc.identities[index] ?? { ...newDraftRole(!doc.identities.length), titles: [] };
			if (!doc.identities[index]) doc.identities.push(role);
		} else if (linked) {
			const id = linked.identityIds[index];
			if (id) {
				const match = doc.identities.find((r) => r.id === id);
				if (!match) throw new ApiError("conflict", "Linked role changed", 409);
				role = match;
			} else {
				role = {
					...newRole(!doc.identities.length),
					organizationKind: "other",
					cardIds: [linked.cardId],
				};
				doc.identities.push(role);
			}
		} else return incomplete();
		const key = `identities[${index}]`;
		// An explicit organization ID takes precedence over the edited name on save.
		if (
			patch.has("organization.local") ||
			patch.has("organization.latin") ||
			patch.has("organizationKind")
		)
			role.organizationId = null;
		both(role.organization, patch, "organization.");
		role.organizationKind = ((patch.get("organizationKind") ?? role.organizationKind) ||
			"other") as OrgKind;
		both(role.department, patch, "department.");
		contacts(
			role.contacts,
			patch,
			"contacts",
			(i) => remove(role.contacts, `${key}.contacts`, i),
			!!linked,
		);
		const titlesInRole: (Bilingual | TitleEdit)[] = role.titles;
		const titles = titlesInRole.filter((row) => !("isCurrent" in row) || row.isCurrent);
		const cleared: number[] = [];
		for (const [slot, change] of rows(patch, "titles")) {
			let row = titles[slot];
			if (!row) {
				if ("identityId" in role) {
					row = bilingual();
					role.titles.push(row);
				} else {
					row = newTitle();
					role.titles.push(row);
				}
			}
			const title = "title" in row ? row.title : row;
			both(title, change);
			if (isEmptyBilingual(title)) cleared.push(titlesInRole.indexOf(row));
		}
		for (const i of cleared.reverse()) remove(role.titles, `${key}.titles`, i);
	}
	const clearedTags: number[] = [];
	for (const [index, patch] of rows(fields, "tags")) {
		const tag = doc.tags[index];
		const name = patch.get("name") ?? tag?.name;
		const category = patch.get("category") ?? tag?.category;
		if (name === "") clearedTags.push(index);
		else if (!name || !category) incomplete();
		else if (tag) {
			tag.name = name;
			tag.category = category as TagCategory;
		} else if ("person" in doc) doc.tags.push({ name, category: category as TagCategory });
		else doc.tags.push({ name, category: category as TagCategory, source: "ai" });
	}
	for (const index of clearedTags.reverse()) remove(doc.tags, "tags", index);
	if (draft) {
		const cleared: number[] = [];
		for (const [index, patch] of rows(fields, "otherText")) {
			const value = patch.get("");
			if (value) draft.otherText.splice(index, 1, value);
			else cleared.push(index);
		}
		for (const index of cleared.reverse()) remove(draft.otherText, "otherText", index);
	}
	return doc;
}
