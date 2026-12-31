import { z } from "zod";
import { tagSaveSchema } from "../../../shared/api.ts";
import { bilingual, isEmptyBilingual, matchKey } from "../../../shared/bilingual.ts";
import {
	contactEditSchema,
	emptyPersonEdit,
	type PersonEdit,
	personEditSchema,
} from "../../../shared/edit.ts";
import { badRequest, notFound } from "../../../shared/errors.ts";
import type { AppContext } from "../../context.ts";
import { readTransaction } from "../../db/util.ts";
import { findPersonCandidates, probeFromDetail } from "../../domain/dedupe.ts";
import { persistPerson, savePerson } from "../../domain/people.ts";
import {
	loadPersonDetails,
	loadPersonSummaries,
	snapshotPersonEdit,
} from "../../domain/people-read.ts";
import { defaultRegion } from "../../domain/settings.ts";
import { DEFAULT_LIMIT, MAX_LIMIT } from "./views.ts";

const printed = z.strictObject({
	local: personEditSchema.shape.name.shape.local.default(""),
	latin: personEditSchema.shape.name.shape.latin.default(""),
});

const role = z.strictObject({
	organization: printed,
	department: printed.default({ local: "", latin: "" }),
	titles: z.array(printed).max(MAX_LIMIT).default([]),
});

const detail = z.strictObject({
	kind: contactEditSchema.shape.kind,
	value: contactEditSchema.shape.value.trim().min(1),
	label: contactEditSchema.shape.label.default(""),
	valueLatin: contactEditSchema.shape.valueLatin.default(""),
});

const contactTag = tagSaveSchema.extend({
	name: tagSaveSchema.shape.name.refine((name) => matchKey(name) !== "", "A tag needs a name"),
});

export const newContactSchema = z.strictObject({
	name: printed,
	familyName: printed.default(bilingual),
	givenName: printed.default(bilingual),
	roles: z.array(role).max(MAX_LIMIT).default([]),
	contacts: z.array(detail).max(MAX_LIMIT).default([]),
	note: personEditSchema.shape.note.default(""),
	tags: z.array(contactTag).max(MAX_LIMIT).default([]),
});

export async function createContact(
	ctx: AppContext,
	input: z.infer<typeof newContactSchema>,
	actor: string,
) {
	if (isEmptyBilingual(input.name)) throw badRequest("Give a local or Latin name for the contact");
	const edit = personEditSchema.parse({
		...emptyPersonEdit(),
		name: input.name,
		familyName: input.familyName,
		givenName: input.givenName,
		note: input.note,
		identities: input.roles.map(({ organization, department, titles }) => ({
			id: null,
			organizationId: null,
			organization,
			organizationKind: "other",
			department,
			isPrimary: false,
			isCurrent: true,
			startDate: null,
			endDate: null,
			note: "",
			titles: titles.map((title) => ({ id: null, title, isCurrent: true })),
			contacts: [],
			cardIds: [],
		})),
		contacts: input.contacts.map((contact) => ({
			...contact,
			id: null,
			extension: "",
			isPrimary: false,
			status: "active",
		})),
		tags: input.tags.map((tag) => ({ ...tag, source: "user" })),
	} satisfies PersonEdit);
	const id = await persistPerson(ctx, null, { edit, baseUpdatedAt: null }, actor);
	return readTransaction(ctx.db, async (db) => {
		// A merge keeper is not the contact we just created. Look up the exact ID.
		const [person] = await loadPersonDetails(db, [id]);
		if (!person || person.status === "merged") {
			return {
				id,
				created: true,
				present: false,
				message: "The contact was created and is no longer present. Do not create it again.",
				possibleDuplicates: [],
			};
		}
		const candidates = await findPersonCandidates(db, probeFromDetail(person), {
			defaultRegion: await defaultRegion(db),
			limit: DEFAULT_LIMIT,
		});
		const matches = await loadPersonSummaries(
			db,
			candidates.map((item) => item.personId),
		);
		const names = new Map(matches.map(({ id, name }) => [id, name]));
		return {
			id: person.id,
			name: person.name,
			possibleDuplicates: candidates.map(({ personId, reasons }) => ({
				personId,
				name: names.get(personId),
				reasons,
			})),
		};
	});
}

export async function updateContact(
	ctx: AppContext,
	personId: string,
	actor: string,
	change: (edit: PersonEdit) => void,
) {
	// Read the version first. A change even during snapshot loading must invalidate this save.
	const row = await ctx.db
		.selectFrom("person")
		.select("updated_at")
		.where("id", "=", personId)
		.executeTakeFirst();
	if (!row) throw notFound("Person");
	const edit = await snapshotPersonEdit(ctx.db, personId);
	if (!edit) throw notFound("Person");
	change(edit);
	return savePerson(
		ctx,
		personId,
		{ edit: personEditSchema.parse(edit), baseUpdatedAt: row.updated_at },
		actor,
	);
}
