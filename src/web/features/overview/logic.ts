import { z } from "zod";
import {
	type DuplicateScan,
	MAX_QUESTION_LENGTH,
	type OrganizationSave,
	organizationSaveSchema,
} from "../../../shared/api.ts";
import {
	displayText,
	EMPTY_BILINGUAL,
	isEmptyBilingual,
	joinBilingual,
} from "../../../shared/bilingual.ts";
import { type ContactEdit, editFromDetail, type PersonSave } from "../../../shared/edit.ts";
import { type CardDraft, parseFieldPath } from "../../../shared/extraction.ts";
import type { Box } from "../../../shared/geometry.ts";
import type {
	OrganizationDetail,
	PersonDetail,
	PersonSummary,
	ReviewItem,
} from "../../../shared/model.ts";
import { reviewPayloadSchemas } from "../../../shared/review.ts";
import { TAG_CATEGORIES, type TagCategory, type UiLanguage } from "../../../shared/vocab.ts";
import { type TranslateFn, timestamp, translate, zhTW } from "../../i18n/index.tsx";

export function scanMessage(scan: DuplicateScan, language: UiLanguage) {
	const t = translate.bind(null, language);
	const { scanned, total, opened, finishedAt } = scan;
	function result(message: string) {
		return finishedAt
			? t("overview.scanResult", { message, when: timestamp(finishedAt, language) })
			: message;
	}
	switch (scan.state) {
		case "queued":
			return t("overview.scanQueued");
		case "running":
			return t("overview.scanProgress", { scanned, total, opened });
		case "cancelled":
			return result(t("overview.scanCancelled", { opened }));
		case "failed":
			return result(t("overview.scanFailed"));
		case "done":
			return result(opened ? t("overview.scanDone", { opened }) : t("overview.scanNone"));
	}
}

export function answerSubject(
	item: Pick<ReviewItem, "kind" | "personId" | "payload">,
	people: Record<string, Pick<PersonSummary, "name" | "nickname">>,
) {
	let ids = item.personId ? [item.personId] : [];
	if (item.kind === "duplicate_person") {
		const pair = reviewPayloadSchemas.duplicate_person.safeParse(item.payload).data;
		if (pair) ids = pair.scope === "pair" ? pair.personIds : pair.candidates.map((c) => c.personId);
	} else if (item.kind === "face_match") {
		const face = reviewPayloadSchemas.face_match.safeParse(item.payload).data;
		if (face) ids = face.candidates.map((c) => c.personId);
	}
	return ids
		.map((id) => {
			const person = people[id];
			return person && (joinBilingual(person.name) || person.nickname);
		})
		.filter(Boolean)
		.join(" · ");
}

export function hasCorrection(value: string, original: string) {
	return value.trim() !== "" && value !== original;
}

/** The person as a fresh, version-checked save document: the editor's own mapping, not a copy of it. */
export function personDocument(person: PersonDetail): PersonSave {
	return { baseUpdatedAt: person.updatedAt, edit: editFromDetail(person) };
}

// Extraction positions describe the card, not the person's merged list. Bind edits to
// explicit stored fields and preselect only an unambiguous match.
export function targets({ edit }: PersonSave) {
	const fields: Array<{
		path: string;
		value: string;
		context: string;
		max: number;
		set: (value: string) => void;
	}> = [];
	function bilingual(path: string, value: typeof edit.name, context = "", onSet?: () => void) {
		for (const side of ["local", "latin"] as const)
			fields.push({
				path: `${path}.${side}`,
				value: value[side],
				context,
				max: 500,
				set: (next) => {
					value[side] = next;
					onSet?.();
				},
			});
	}
	function contacts(path: string, items: ContactEdit[], label: string) {
		items.forEach((contact, index) => {
			for (const key of ["label", "value", "valueLatin", "extension"] as const) {
				fields.push({
					path: `${path}[${index}].${key}`,
					value: contact[key],
					context: [label, contact.label, contact.value].filter(Boolean).join(" · "),
					max: key === "label" ? 100 : key === "extension" ? 20 : 2000,
					set: (next) => {
						contact[key] = next;
					},
				});
			}
		});
	}
	bilingual("person.name", edit.name);
	for (const key of ["nickname", "reading"] as const)
		fields.push({
			path: `person.${key}`,
			value: edit[key],
			context: "",
			max: 200,
			set: (value) => {
				edit[key] = value;
			},
		});
	contacts("sharedContacts", edit.contacts, "");
	edit.identities.forEach((role, index) => {
		const path = `identities[${index}]`;
		const context = joinBilingual(role.organization);
		bilingual(`${path}.organization`, role.organization, context, () => {
			role.organizationId = null;
		});
		bilingual(`${path}.department`, role.department, context);
		contacts(`${path}.contacts`, role.contacts, context);
		role.titles.forEach((item, i) => {
			bilingual(`${path}.titles[${i}]`, item.title, context);
		});
	});
	return fields;
}

export function matchingPath(save: PersonSave, path: string, value: string) {
	const pattern = (key: string) => key.replace(/\[\d+\]/g, "[]");
	const matches = targets(save).filter(
		(field) => pattern(field.path) === pattern(path) && field.value === value,
	);
	return matches.length === 1 ? (matches[0]?.path ?? "") : "";
}

export function orgForm(org?: OrganizationDetail): OrganizationSave {
	return organizationSaveSchema.parse(
		org
			? { ...org, baseUpdatedAt: org.updatedAt }
			: { name: EMPTY_BILINGUAL, kind: "company", website: "", note: "", baseUpdatedAt: null },
	);
}

export function validName({ name }: OrganizationSave) {
	return !isEmptyBilingual(name) && organizationSaveSchema.shape.name.safeParse(name).success;
}

export function byCategory<T extends { category: TagCategory }>(items: T[]) {
	return TAG_CATEGORIES.map((category) => ({
		category,
		items: items.filter((item) => item.category === category),
	})).filter((group) => group.items.length);
}

const recent = z.discriminatedUnion("mode", [
	z.object({ mode: z.literal("q"), text: z.string().trim().min(1).max(200) }),
	z.object({
		mode: z.literal("ask"),
		text: z
			.string()
			.trim()
			.min(1)
			.refine((text) => text.length <= MAX_QUESTION_LENGTH),
	}),
]);
export type Recent = z.infer<typeof recent>;
export function parseRecent(raw: string | null): Recent[] {
	try {
		return recent
			.array()
			.parse(JSON.parse(raw ?? "[]"))
			.slice(0, 8);
	} catch {
		return [];
	}
}
export function remember(previous: Recent[], entry: Recent) {
	return [
		entry,
		...previous.filter((item) => item.mode !== entry.mode || item.text !== entry.text),
	].slice(0, 8);
}

export function faceBounds(box: Box, width: number, height: number) {
	// Face boxes are pixel coordinates after normalizePhoto rotates and caps the long edge.
	const scale = Math.min(1, 4096 / Math.max(width, height));
	const w = Math.round(width * scale),
		h = Math.round(height * scale);
	return {
		left: `${(box.x * 100) / w}%`,
		top: `${(box.y * 100) / h}%`,
		width: `${(box.width * 100) / w}%`,
		height: `${(box.height * 100) / h}%`,
	};
}

export function fieldLabel(
	path: string,
	t: TranslateFn,
	draft?: CardDraft,
	prefer: "local" | "latin" = "local",
) {
	type Key = keyof typeof zhTW.overview.fields;
	const steps = parseFieldPath(path) ?? [];
	const roleIndex = steps[0] === "identities" ? steps[1] : undefined;
	const role = typeof roleIndex === "number" ? draft?.identities[roleIndex] : undefined;
	const context =
		typeof roleIndex === "number"
			? (role &&
					(displayText(role.organization, prefer) || displayText(role.department, prefer))) ||
				t("cards.role", { n: roleIndex + 1 })
			: "";
	const contactIndex =
		steps[0] === "sharedContacts" ? steps[1] : steps[2] === "contacts" ? steps[3] : undefined;
	const contact =
		typeof contactIndex === "number"
			? (role?.contacts ?? (steps[0] === "sharedContacts" ? draft?.sharedContacts : undefined))?.[
					contactIndex
				]
			: undefined;
	const parts = steps.filter((step) => typeof step === "string");
	const end = parts.at(-1);
	const script = end === "latin" || end === "local" ? end : undefined;
	const field = script ? parts.at(-2) : end;
	let name = path;
	if (field && Object.hasOwn(zhTW.overview.fields, field))
		name = t(`overview.fields.${field as Key}`);
	else if (field === "organizationKind") name = t("cards.orgKind");
	else if (field === "otherText") name = t("cards.other");
	else if (field === "kind") name = t("cards.kind");
	else if (parts.includes("suggestedTags") || parts.includes("tags")) name = t("cards.tag");
	const kind = contact ? t(`cards.contacts.${contact.kind}`) : "";
	return [
		kind,
		kind && field === "value" ? "" : name,
		script && t(`overview.fields.${script}`),
		context,
	]
		.filter(Boolean)
		.join(" · ");
}
