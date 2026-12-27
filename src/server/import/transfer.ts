import { z } from "zod";
import type { DraftIdentity, ExtractedContact } from "../../shared/extraction.ts";
import { TAG_CATEGORIES } from "../../shared/vocab.ts";
import type { ImportedContact, ImportedRole } from "./types.ts";

export function readJson<T>(text: string, schema: z.ZodType<T>) {
	try {
		return schema.safeParse(JSON.parse(text)).data;
	} catch {
		return undefined;
	}
}

export const categories = z.array(z.enum(TAG_CATEGORIES));

export function nativeTags(contact: ImportedContact, kinds: z.infer<typeof categories>) {
	contact.native = new Map();
	if (kinds.length === contact.tags.length)
		contact.draft.tags = contact.tags.map((name, i) => ({ name, category: kinds[i] ?? "custom" }));
}

export function pointState(
	contact: ImportedContact,
	point: ExtractedContact,
	primary: boolean,
	retired: boolean,
) {
	contact.native?.set(point, { isPrimary: primary, status: retired ? "retired" : "active" });
}

export function restoreTitles(
	role: DraftIdentity,
	history: ImportedRole,
	order: string,
	grouped = true,
) {
	if (order.length !== role.titles.length || /[^CP]/.test(order)) return;
	const pastTitles: number[] = [];
	let current = 0;
	let past = order.split("C").length - 1;
	if (grouped && past !== role.titles.length - history.pastTitles.length) return;
	const titles = role.titles.map((title, i) => {
		const held = order[i] === "C";
		if (!held) pastTitles.push(i);
		return grouped ? (role.titles[held ? current++ : past++] ?? title) : title;
	});
	role.titles = titles;
	history.pastTitles = pastTitles;
}
