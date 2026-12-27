import { createHash } from "node:crypto";
import type { CountryCode } from "libphonenumber-js/max";
import type { ImportDecision, ImportPreview, ImportReport } from "../../shared/api.ts";
import { displayText, EMPTY_BILINGUAL, matchKey } from "../../shared/bilingual.ts";
import { type PersonEdit, personEditSchema } from "../../shared/edit.ts";
import { AppError, badRequest } from "../../shared/errors.ts";
import { localDate } from "../../shared/ids.ts";
import type { PersonCandidate } from "../../shared/review.ts";
import type { UiLanguage } from "../../shared/vocab.ts";
import { sha256Hex } from "../blobs/store.ts";
import type { AppContext } from "../context.ts";
import type { Queryable } from "../db/schema.ts";
import { inChunks } from "../db/util.ts";
import {
	type IMPORT_EXTRA_LABELS,
	type ImportEncoding,
	type ImportedContact,
	parseImportFile,
} from "../import/index.ts";
import { linkDraftToPerson, type MergeOutcome, mergeDraftIntoPerson } from "./confirm.ts";
import {
	findPersonCandidates,
	latinNameWords,
	type PersonProbe,
	probeFromDraft,
} from "./dedupe.ts";
import { insertPersonPhoto, scanPersonPhoto, storePhotoBlobs } from "./faces.ts";
import { currentPersonId } from "./merge.ts";
import { normalizeContact } from "./normalize.ts";
import { loadPersonSummaries, snapshotPersonEdit } from "./people-read.ts";
import { applyPersonEdit } from "./person-edit.ts";
import { readSetting } from "./settings.ts";
import { tagNameKey } from "./tags.ts";

type ImportOptions = { encoding?: ImportEncoding | undefined };
type ApplyOptions = ImportOptions & { fileSha256: string; decisions: readonly ImportDecision[] };

function fingerprint(bytes: Uint8Array, encoding: ImportEncoding) {
	return createHash("sha256").update(encoding).update("\0").update(bytes).digest("hex");
}

function readFile(bytes: Uint8Array, { encoding }: ImportOptions) {
	return parseImportFile(bytes, encoding === undefined ? {} : { encoding });
}

// Like the card search, accept short Latin names in either order. Sharing an
// organisation alone is not evidence that two colleagues are the same person.
function fileKeys(probe: PersonProbe, region: CountryCode) {
	const keys = new Set<string>();
	const local = matchKey(probe.name.local);
	const latin = matchKey(probe.name.latin);
	if (local) keys.add(`local:${local}`);
	if (latin) {
		keys.add(`latin:${latin}`);
		const words = latinNameWords(probe.name.latin);
		if (words.length <= 3) keys.add(`words:${words.sort().join(" ")}`);
	}
	for (const { kind, value } of probe.contacts) {
		if (kind !== "email" && kind !== "phone" && kind !== "mobile") continue;
		const { normalized } = normalizeContact(kind, value, region);
		if (normalized) keys.add(`${kind === "email" ? "email" : "phone"}:${normalized}`);
	}
	return keys;
}

export async function previewImport(
	ctx: AppContext,
	bytes: Uint8Array,
	options: ImportOptions = {},
): Promise<ImportPreview> {
	const { format, encoding, unmappedColumns, contacts } = readFile(bytes, options);
	const { defaultRegion, language } = await readSetting(ctx.db, "preferences");
	const first = new Map<string, number>();
	const duplicates = new Map<number, number>();
	const matches = new Map<number, PersonCandidate[]>();
	const ids = new Set<string>();
	const summaries = [];
	for (const contact of contacts) {
		const { position, draft, roles } = contact;
		const probe = probeFromDraft(draft);
		// Remember just one peer per position so a shared switchboard cannot create a quadratic response.
		for (const key of fileKeys(probe, defaultRegion)) {
			const other = first.get(key);
			if (other === undefined) first.set(key, position);
			else {
				if (!duplicates.has(position)) duplicates.set(position, other);
				if (!duplicates.has(other)) duplicates.set(other, position);
			}
		}
		const candidates = await findPersonCandidates(ctx.db, probe, { defaultRegion });
		matches.set(position, candidates);
		for (const candidate of candidates) ids.add(candidate.personId);
		summaries.push({
			position,
			summary: {
				name: probe.name,
				roles: draft.identities.map((role, index) => ({
					organization: role.organization,
					title:
						role.titles.find((_, i) => !roles[index]?.pastTitles.includes(i)) ?? EMPTY_BILINGUAL,
					isCurrent: roles[index]?.isCurrent ?? true,
				})),
				phone: probe.contacts.find((c) => c.kind === "phone" || c.kind === "mobile")?.value ?? "",
				email: probe.contacts.find((c) => c.kind === "email")?.value ?? "",
			},
			counts: {
				roles: draft.identities.length,
				contacts: probe.contacts.length,
				tags: contact.tags.length,
				photo: contact.photo !== null,
				note: contact.note !== "",
			},
			extras: contact.extras,
			skipped: contact.skipped,
		});
	}
	const people = await loadPersonSummaries(ctx.db, [...ids]);
	const byId = new Map(people.map((p) => [p.id, p]));
	return {
		fileSha256: fingerprint(bytes, encoding),
		format,
		encoding,
		unmappedColumns,
		contacts: summaries.map((row) => ({
			...row,
			duplicatePosition: duplicates.get(row.position) ?? null,
			candidates: (matches.get(row.position) ?? []).flatMap(({ personId, reasons }) => {
				const person = byId.get(personId);
				if (person?.status !== "active") return [];
				const prefer = language === "en" ? "latin" : "local";
				const displayName =
					displayText(person.name, prefer) ||
					person.nickname ||
					displayText(person.headline?.organization ?? EMPTY_BILINGUAL, prefer) ||
					personId;
				return [{ personId, displayName, headline: person.headline, reasons }];
			}),
		})),
	};
}

const labels: Record<(typeof IMPORT_EXTRA_LABELS)[number], string> = {
	Birthday: "生日",
	Anniversary: "紀念日",
	Date: "日期",
	"Related person": "關係人",
	Gender: "性別",
	Language: "語言",
	"Time zone": "時區",
	Location: "地點",
	Role: "角色",
	"PO box": "郵政信箱",
	"Maiden name": "婚前姓氏",
};
const translatedLabels = new Map(Object.entries(labels));

function importNote(contact: ImportedContact, language: UiLanguage) {
	const extras = contact.extras.map(({ label, value }) => {
		const name = language === "zh-TW" ? (translatedLabels.get(label) ?? label) : label;
		return `${name}: ${value}`;
	});
	return [contact.note, ...extras].filter(Boolean).join("\n");
}

async function addTags(db: Queryable, edit: PersonEdit, names: string[]) {
	const known = new Set(edit.tags.map((t) => matchKey(t.name)));
	const existing = await inChunks(names.map(matchKey), (part) =>
		db
			.selectFrom("tag")
			.select(["name", tagNameKey.as("name_key"), "category"])
			.where(tagNameKey, "in", part)
			.orderBy("id")
			.execute(),
	);
	// Prefer the oldest spelling when the same name exists in several categories.
	const byName = new Map(existing.reverse().map((t) => [t.name_key, t]));
	for (const name of names) {
		const key = matchKey(name);
		if (known.has(key)) continue;
		known.add(key);
		const tag = byName.get(key);
		edit.tags.push({
			name: tag?.name ?? name,
			category: tag?.category ?? "custom",
			source: "user",
		});
	}
}

function applyRoles(
	contact: ImportedContact,
	base: PersonEdit | null,
	{ edit, identityIndexes }: MergeOutcome,
) {
	for (const [index, info] of contact.roles.entries()) {
		const position = identityIndexes[index] ?? -1;
		const role = edit.identities[position];
		if (!role) continue;
		const stored = base?.identities[position];
		if (!stored) role.isCurrent = info.isCurrent;
		role.startDate ??= info.startDate;
		role.endDate ??= info.endDate;
		if (info.note && role.note !== info.note)
			role.note = [role.note, info.note].filter(Boolean).join("\n");

		if (!stored) {
			for (const i of info.pastTitles) {
				const title = role.titles[i];
				if (title) title.isCurrent = false;
			}
			continue;
		}
		// A linked role keeps its original titles first. Only titles appended by
		// the merge can be marked past, and their indexes may differ from the file.
		const added = role.titles.slice(stored.titles.length);
		for (const i of info.pastTitles) {
			const source = contact.draft.identities[index]?.titles[i];
			const title = added.find(
				(t) =>
					t.isCurrent &&
					t.title.local === source?.local.trim() &&
					t.title.latin === source.latin.trim(),
			);
			if (title) title.isCurrent = false;
		}
	}
}

async function mergeTarget(db: Queryable, id: string) {
	const personId = await currentPersonId(db, id);
	const person = await db
		.selectFrom("person")
		.select("status")
		.where("id", "=", personId)
		.executeTakeFirst();
	if (person?.status !== "active")
		throw new AppError("conflict", "Only an active person can receive an import");
	const base = await snapshotPersonEdit(db, personId);
	if (!base) throw new AppError("not_found", "Person not found");
	return { personId, base };
}

// The card linker matches by organisation. An address book can also identify
// separate jobs at the same organisation by department or employment history.
function linkImportRoles(base: PersonEdit, contact: ImportedContact) {
	const { draft } = contact;
	const taken = new Set<string>();
	const identities = draft.identities.map((role, index) => {
		const eligible = base.identities.filter((stored) => {
			if (
				!stored.id ||
				taken.has(stored.id) ||
				stored.isCurrent !== contact.roles[index]?.isCurrent
			)
				return false;
			for (const side of ["local", "latin"] as const) {
				const before = matchKey(stored.department[side]);
				const incoming = matchKey(role.department[side]);
				if (before && incoming && before !== incoming) return false;
			}
			return true;
		});
		const [linked] = linkDraftToPerson(
			{ ...base, identities: eligible },
			{ ...draft, identities: [role] },
		).identities;
		if (!linked?.identityId) return role;
		taken.add(linked.identityId);
		return { ...linked, historyDecision: "keep_all" as const };
	});
	return { ...draft, identities };
}

async function saveContact(
	ctx: AppContext,
	contact: ImportedContact,
	target: string | null,
	actor: string,
) {
	const now = ctx.now();
	return ctx.db.transaction().execute(async (tx) => {
		const { defaultRegion, language } = await readSetting(tx, "preferences");
		const { personId, base } =
			target === null ? { personId: null, base: null } : await mergeTarget(tx, target);
		const draft = base ? linkImportRoles(base, contact) : contact.draft;
		const outcome = mergeDraftIntoPerson(base, draft, {
			cardId: null,
			isSelf: false,
			defaultRegion,
			aiTagKeys: new Set(),
		});
		applyRoles(contact, base, outcome);
		const { edit } = outcome;
		const note = importNote(contact, language);
		if (!base) edit.note = note;
		else if (note) {
			const day = localDate(ctx.config.timeZone, now);
			const heading = `— ${language === "zh-TW" ? "匯入" : "Imported"} ${day} —`;
			edit.note = [edit.note, heading, note].filter(Boolean).join("\n");
		}
		edit.lastContactedDate ??= contact.lastContactedDate;
		if (edit.nextFollowupDate === null && !edit.nextFollowupNote) {
			edit.nextFollowupDate = contact.nextFollowupDate;
			edit.nextFollowupNote = contact.nextFollowupNote;
		}
		await addTags(tx, edit, contact.tags);
		const validated = personEditSchema.safeParse(edit);
		if (!validated.success) {
			const issue = validated.error.issues[0];
			throw badRequest(`Invalid contact field ${issue?.path.join(".")}: ${issue?.message}`);
		}
		return applyPersonEdit(tx, now.toISOString(), personId, validated.data, {
			actor,
			action: "import",
			defaultRegion,
		});
	});
}

function hasPhoto(db: Queryable, personId: string, sha: string) {
	return db
		.selectFrom("person_photo")
		.select("id")
		.where("person_id", "=", personId)
		.where("original_sha", "=", sha)
		.executeTakeFirst();
}

async function importPhoto(ctx: AppContext, personId: string, bytes: Uint8Array, actor: string) {
	// Native exports may already contain the stored JPEG. Other files acquire
	// their stored hash only after normalization. Check it atomically with insertion.
	if (await hasPhoto(ctx.db, personId, sha256Hex(bytes))) return;
	const stored = await storePhotoBlobs(ctx, bytes);
	const id = await ctx.db.transaction().execute(async (tx) => {
		if (await hasPhoto(tx, personId, stored.originalSha)) return null;
		const person = await tx
			.selectFrom("person")
			.select("status")
			.where("id", "=", personId)
			.executeTakeFirst();
		if (person?.status !== "active")
			throw new AppError("conflict", "Import target is no longer active");
		return insertPersonPhoto(tx, ctx.now().toISOString(), stored, { personId, cardId: null });
	});
	if (id) await scanPersonPhoto(ctx, id, actor);
}

function readPreviewedFile(bytes: Uint8Array, options: ApplyOptions) {
	const mismatch = new AppError(
		"conflict",
		"The file or encoding differs from the preview. Preview it again before importing.",
	);
	if (options.encoding !== undefined) {
		if (fingerprint(bytes, options.encoding) !== options.fileSha256) throw mismatch;
		return readFile(bytes, options);
	}
	let parsed: ReturnType<typeof readFile>;
	try {
		parsed = readFile(bytes, options);
	} catch (error) {
		// The preview parsed successfully. A different decoding may not even find a header.
		if (error instanceof AppError) throw mismatch;
		throw error;
	}
	if (fingerprint(bytes, parsed.encoding) !== options.fileSha256) throw mismatch;
	return parsed;
}

export async function applyImport(
	ctx: AppContext,
	bytes: Uint8Array,
	options: ApplyOptions,
	actor: string,
): Promise<ImportReport> {
	const { contacts } = readPreviewedFile(bytes, options);
	const decisions = new Map(options.decisions.map((d) => [d.position, d]));
	if (decisions.size !== options.decisions.length)
		throw badRequest("Choose only one action per contact");
	const report: ImportReport = { created: [], merged: [], skipped: [], failed: [] };
	for (const contact of contacts) {
		const { position, photo } = contact;
		const decision = decisions.get(position);
		if (!decision || decision.action === "skip") {
			report.skipped.push(position);
			continue;
		}
		let personId: string;
		try {
			const target = decision.action === "merge" ? decision.personId : null;
			const saved = await saveContact(ctx, contact, target, actor);
			personId = saved.personId;
			(saved.created ? report.created : report.merged).push({ position, personId });
		} catch (error) {
			if (!(error instanceof AppError))
				ctx.log.error("Could not save imported contact", { position, error });
			report.failed.push({
				position,
				message: error instanceof AppError ? error.message : "Could not save this contact",
			});
			continue;
		}
		if (photo) {
			try {
				await importPhoto(ctx, personId, photo.bytes, actor);
			} catch {
				// The person is already committed. Preserve its id so a retry need not create a duplicate.
				report.failed.push({
					position,
					message: "Contact saved, but the photo could not be processed",
				});
			}
		}
		ctx.events.publish({ type: "person", personId });
	}
	return report;
}
