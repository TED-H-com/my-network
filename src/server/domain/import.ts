import { createHash } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import type { CountryCode } from "libphonenumber-js/max";
import {
	deletedImportPerson,
	type ImportDecision,
	type ImportedPerson,
	type ImportPreview,
	type ImportReport,
	type Preferences,
} from "../../shared/api.ts";
import {
	displayText,
	EMPTY_BILINGUAL,
	isEmptyBilingual,
	matchKey,
} from "../../shared/bilingual.ts";
import { importOrMergeEditSchema, type PersonEdit } from "../../shared/edit.ts";
import { AppError, badRequest } from "../../shared/errors.ts";
import { localDate, newId } from "../../shared/ids.ts";
import type { Tag } from "../../shared/model.ts";
import { appendNoteLines } from "../../shared/note.ts";
import type { PersonCandidate } from "../../shared/review.ts";
import type { UiLanguage } from "../../shared/vocab.ts";
import { sha256Hex } from "../blobs/store.ts";
import type { AppContext } from "../context.ts";
import type { Queryable, TagTable } from "../db/schema.ts";
import { chunk, inChunks, readTransaction } from "../db/util.ts";
import {
	type IMPORT_EXTRA_LABELS,
	type ImportEncoding,
	type ImportedContact,
	parseImportFile,
} from "../import/index.ts";
import { linkDraftToPerson, type MergeOutcome, mergeDraftIntoPerson } from "./confirm.ts";
import { findCandidateBatch, latinNameWords, type PersonProbe, probeFromDraft } from "./dedupe.ts";
import { insertPersonPhoto, scanPersonPhoto, storePhotoBlobs } from "./faces.ts";
import {
	importOrganizations,
	importTags,
	insertImportPeople,
	resolveImportTags,
} from "./import-people.ts";
import { currentPersonId } from "./merge.ts";
import { fillNameParts } from "./name-parts.ts";
import { normalizeContact } from "./normalize.ts";
import { loadPersonSummaries, snapshotPersonEdit } from "./people-read.ts";
import { applyPersonEdit, preparePersonEdit } from "./person-edit.ts";
import { readSetting } from "./settings.ts";

type ImportOptions = { encoding?: ImportEncoding | undefined };
type ApplyOptions = ImportOptions & {
	signal?: AbortSignal;
	fileSha256: string;
	decisions: readonly ImportDecision[];
};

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
	return {
		fileSha256: fingerprint(bytes, encoding),
		format,
		encoding,
		unmappedColumns,
		contacts: await previewRows(snapshots(ctx), contacts, describeMatches),
	};
}

type PreviewRow = ImportPreview["contacts"][number];
type StoredCandidate = Pick<PersonCandidate, "personId" | "reasons">;
type Read = <T>(work: (db: Queryable) => Promise<T>) => Promise<T>;

// One snapshot for each batch of lookups.
function snapshots(ctx: AppContext): Read {
	return (work) => readTransaction(ctx.db, work);
}

// A saved Google preview keeps only historical evidence. Resolve names when it is opened.
export function previewContacts(ctx: AppContext, contacts: ImportedContact[]) {
	return previewRows(snapshots(ctx), contacts, async (_db, matches) =>
		matches.map((group) => group.map(({ personId, reasons }) => ({ personId, reasons }))),
	);
}

/**
 * For a caller that already reads inside one snapshot: nothing here opens another.
 * `file` adds the peers that a page of `contacts` has on other pages.
 */
export function previewInSnapshot(
	db: Queryable,
	contacts: ImportedContact[],
	file?: ImportedContact[],
) {
	return previewRows((work) => work(db), contacts, describeMatches, file);
}

async function previewRows<T>(
	read: Read,
	contacts: ImportedContact[],
	candidatesFor: (
		db: Queryable,
		matches: PersonCandidate[][],
		language: UiLanguage,
	) => Promise<T[][]>,
	file?: ImportedContact[],
) {
	const first = new Map<string, number>();
	const duplicates = new Map<number, number>();
	// Remember just one peer per position so a shared switchboard cannot create a quadratic response.
	function peers(position: number, probe: PersonProbe, region: CountryCode) {
		for (const key of fileKeys(probe, region)) {
			const other = first.get(key);
			if (other === undefined) first.set(key, position);
			else {
				if (!duplicates.has(position)) duplicates.set(position, other);
				if (!duplicates.has(other)) duplicates.set(other, position);
			}
		}
	}
	if (file) {
		// Only `contacts` go through the organization and person lookups below.
		const { defaultRegion } = await read((db) => readSetting(db, "preferences"));
		for (const { position, draft } of file) peers(position, probeFromDraft(draft), defaultRegion);
	}
	const summaries = [];
	for (const part of chunk(contacts)) {
		const rows = part.map((contact) => ({ contact, probe: probeFromDraft(contact.draft) }));
		const identities = part.flatMap((contact) => contact.draft.identities);
		// Resolve former organization names, compare people and read any live labels
		// together. File-wide peer matching and formatting run after the batch closes.
		const { defaultRegion, organizations, candidates } = await read(async (db) => {
			const { defaultRegion, language } = await readSetting(db, "preferences");
			const lookup = await importOrganizations(db, identities);
			const organizations = rows.map(({ contact, probe }) =>
				contact.draft.identities.map((role, index) => {
					const row = lookup.match(role, !!contact.native)?.row;
					if (!row) return undefined;
					const name = { local: row.name_local, latin: row.name_latin };
					probe.organizations[index] = name;
					return { id: row.id, name };
				}),
			);
			const matches = await findCandidateBatch(
				db,
				rows.map((row) => row.probe),
				{ defaultRegion },
			);
			return {
				defaultRegion,
				organizations,
				candidates: await candidatesFor(db, matches, language),
			};
		});
		for (const [rowIndex, { contact, probe }] of rows.entries()) {
			const { position, draft, roles } = contact;
			if (!file) peers(position, probe, defaultRegion);
			summaries.push({
				candidates: candidates[rowIndex] ?? [],
				position,
				summary: {
					name: probe.name,
					tags: contact.tags,
					roles: draft.identities.map((role, index) => ({
						organization: role.organization,
						organizationMatch: organizations[rowIndex]?.[index],
						department: role.department,
						title:
							role.titles.find(
								(title, i) => !isEmptyBilingual(title) && !roles[index]?.pastTitles.includes(i),
							) ?? EMPTY_BILINGUAL,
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
	}
	return summaries.map((row) => ({
		...row,
		duplicatePosition: duplicates.get(row.position) ?? null,
	}));
}

export async function describeCandidates(
	db: Queryable,
	rows: (Omit<PreviewRow, "candidates"> & { candidates: StoredCandidate[] })[],
): Promise<ImportPreview["contacts"]> {
	const matches = rows.map((row) => row.candidates);
	const candidates = await readTransaction(db, async (tx) => {
		const { language } = await readSetting(tx, "preferences");
		return describeMatches(tx, matches, language);
	});
	return rows.map((row, i) => ({ ...row, candidates: candidates[i] ?? [] }));
}

async function describeMatches(db: Queryable, matches: StoredCandidate[][], language: UiLanguage) {
	const ids = new Set(matches.flatMap((group) => group.map((c) => c.personId)));
	const people = await loadPersonSummaries(db, [...ids]);
	const byId = new Map(people.map((p) => [p.id, p]));
	return matches.map((group) =>
		group.flatMap(({ personId, reasons }) => {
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
	);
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

export function importNote(contact: ImportedContact, language: UiLanguage) {
	const extras = contact.extras.map(({ label, value }) => {
		const name = language === "zh-TW" ? (translatedLabels.get(label) ?? label) : label;
		return `${name}: ${value}`;
	});
	return [contact.note, ...extras].filter(Boolean).join("\n");
}

function addTags(edit: PersonEdit, names: string[], byName: ReadonlyMap<string, Tag>) {
	const known = new Set(edit.tags.map((t) => matchKey(t.name)));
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
		const block = contact.draft.identities[index];
		if (!role || !block) continue;
		const stored = base?.identities[position];
		if (!stored) role.isCurrent = info.isCurrent;
		role.startDate ??= info.startDate;
		role.endDate ??= info.endDate;
		if (info.note && role.note !== info.note)
			role.note = [role.note, info.note].filter(Boolean).join("\n");

		if (!stored) {
			// The card merger drops blank titles. Keep the history flags in the same order.
			const past = new Set(info.pastTitles);
			const flags = block.titles.flatMap((title, i) =>
				isEmptyBilingual(title) ? [] : [past.has(i)],
			);
			for (const [i, title] of role.titles.entries()) title.isCurrent = !flags[i];
			continue;
		}
		// A linked role keeps its original titles first. Only titles appended by
		// the merge can be marked past, and their indexes may differ from the file.
		const added = role.titles.slice(stored.titles.length);
		for (const i of info.pastTitles) {
			const source = block.titles[i];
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
		// Native matching already considered both scripts and kind. A missing id
		// means create a separate organisation, even if a stored name looks similar.
		if (contact.native && role.organizationId === null) return role;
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

function contactEdit(
	contact: ImportedContact,
	base: PersonEdit | null,
	{ language, defaultRegion }: Preferences,
	tags: ReadonlyMap<string, Tag>,
	now: Date,
	timeZone: string,
) {
	const draft = base ? linkImportRoles(base, contact) : contact.draft;
	const outcome = mergeDraftIntoPerson(base, draft, {
		cardId: null,
		isSelf: false,
		defaultRegion,
		aiTagKeys: new Set(),
		importedPoints: contact.native,
	});
	applyRoles(contact, base, outcome);
	const { edit } = outcome;
	// Google previews staged before the migration have neither field.
	if (contact.familyName && contact.givenName) {
		if (base) fillNameParts(edit, contact);
		else {
			edit.familyName = contact.familyName;
			edit.givenName = contact.givenName;
		}
	}
	const note = importNote(contact, language);
	if (!base) edit.note = note;
	else if (note) {
		const day = localDate(timeZone, now);
		const heading = `— ${language === "zh-TW" ? "匯入" : "Imported"} ${day} —`;
		// The check of the whole edit below refuses a note that grew too long.
		edit.note = appendNoteLines(edit.note, note, Number.POSITIVE_INFINITY, heading).note;
	}
	edit.lastContactedDate ??= contact.lastContactedDate;
	if (edit.nextFollowupDate === null && !edit.nextFollowupNote) {
		edit.nextFollowupDate = contact.nextFollowupDate;
		edit.nextFollowupNote = contact.nextFollowupNote;
	}
	if (!draft.tags.length) addTags(edit, contact.tags, tags);
	const validated = importOrMergeEditSchema.safeParse(edit);
	if (!validated.success) {
		const issue = validated.error.issues[0];
		throw badRequest(`Invalid contact field ${issue?.path.join(".")}: ${issue?.message}`);
	}
	return validated.data;
}

type SaveResult = { contact: ImportedContact } & (
	| { personId: string; created: boolean }
	| { error: unknown }
);

export function chooseOrganizations(contact: ImportedContact, decision: ImportDecision) {
	if (decision.action !== "skip" && decision.organizationIds) {
		for (const [index, role] of contact.draft.identities.entries()) {
			role.organizationId = decision.organizationIds[index] ?? null;
		}
	}
}

export async function saveImportContact(
	tx: Queryable,
	contact: ImportedContact,
	target: string | null,
	actor: string,
	preferences: Preferences,
	now: Date,
	timeZone: string,
) {
	const { personId, base } =
		target === null ? { personId: null, base: null } : await mergeTarget(tx, target);
	const tags = await importTags(tx, contact.tags);
	// Resolve former names and selections before linking to a stored role.
	const organizations = await importOrganizations(tx, contact.draft.identities);
	const identities = contact.draft.identities.map((role) => {
		const match = organizations.match(role, !!contact.native);
		return match ? { ...role, organizationId: match.row.id } : role;
	});
	const resolved = { ...contact, draft: { ...contact.draft, identities } };
	const edit = contactEdit(resolved, base, preferences, tags, now, timeZone);
	// Let normal name resolution fill missing fields only on a direct match.
	for (const role of edit.identities) {
		if (
			role.id === null &&
			role.organizationId &&
			organizations.match(role, !!contact.native)?.direct
		)
			role.organizationId = null;
	}
	const saved = await applyPersonEdit(tx, now.toISOString(), personId, edit, {
		actor,
		action: "import",
		nativeImport: !!contact.native,
		defaultRegion: preferences.defaultRegion,
	});
	return { contact, ...saved };
}

async function saveContact(
	ctx: AppContext,
	contact: ImportedContact,
	target: string | null,
	actor: string,
	preferences: Preferences,
): Promise<SaveResult> {
	const now = ctx.now();
	try {
		return await ctx.db
			.transaction()
			.execute((tx) =>
				saveImportContact(tx, contact, target, actor, preferences, now, ctx.config.timeZone),
			);
	} catch (error) {
		return { contact, error };
	}
}

export const IMPORT_CHUNK_SIZE = 400;

async function saveNewContacts(
	ctx: AppContext,
	contacts: ImportedContact[],
	actor: string,
	preferences: Preferences,
): Promise<SaveResult[]> {
	const now = ctx.now();
	const at = now.toISOString();
	try {
		return await ctx.db.transaction().execute(async (tx) => {
			const known = await importTags(
				tx,
				contacts.flatMap((c) => c.tags),
			);
			const pending: TagTable[] = [];
			const people = [];
			const results: SaveResult[] = [];
			for (const contact of contacts) {
				try {
					const edit = preparePersonEdit(
						contactEdit(contact, null, preferences, known, now, ctx.config.timeZone),
						!!contact.native,
					);
					const tags = resolveImportTags(edit, known, pending, at);
					const personId = newId();
					people.push({ edit, tags, personId, native: !!contact.native });
					results.push({ contact, personId, created: true });
				} catch (error) {
					results.push({ contact, error });
				}
			}
			await insertImportPeople(tx, people, pending, at, actor, preferences.defaultRegion);
			return results;
		});
	} catch (error) {
		// The transaction rolled back, including its tags and history. Replay in file order.
		ctx.log.warn("Retrying imported contacts individually", { error, count: contacts.length });
		const results = [];
		for (const contact of contacts)
			results.push(await saveContact(ctx, contact, null, actor, preferences));
		return results;
	}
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

// The database removes NUL from text columns, while JSON would escape it in
// history. Use the single-save readback for such rows, including encoded vCards.
function containsNul(value: unknown): boolean {
	if (typeof value === "string") return value.includes("\u0000");
	if (!value || typeof value !== "object" || value instanceof Uint8Array) return false;
	return Object.values(value).some(containsNul);
}

export async function reportSave(
	ctx: AppContext,
	report: ImportReport,
	result: SaveResult,
	actor: string,
): Promise<string | undefined> {
	const { position, photo } = result.contact;
	if ("error" in result) {
		const { error } = result;
		if (!(error instanceof AppError))
			ctx.log.error("Could not save imported contact", { position, error });
		report.failed.push({
			position,
			message: error instanceof AppError ? error.message : "Could not save this contact",
			...(error instanceof AppError && error.details?.reason === "organization_missing"
				? { reason: error.details.reason }
				: {}),
		});
		return;
	}
	const { personId, created } = result;
	(created ? report.created : report.merged).push({ position, personId });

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

	return personId;
}

// File imports return directly. A previous batch can disappear while a later
// batch or a photo is saving. The open report uses the same check after a change.
export async function refreshImportLinks(db: Queryable, links: ImportedPerson[]) {
	const ids = links.flatMap(({ personId }) => (personId === null ? [] : [personId]));
	const found = await inChunks(ids, (part) =>
		db.selectFrom("person").select("id").where("id", "in", part).execute(),
	);
	const present = new Set(found.map((row) => row.id));
	return links.map((row) =>
		row.personId !== null && present.has(row.personId)
			? row
			: { position: row.position, ...deletedImportPerson },
	);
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
	const preferences = await readSetting(ctx.db, "preferences");
	for (const part of chunk(contacts, IMPORT_CHUNK_SIZE)) {
		// SQLite can finish a whole transaction in microtasks. Give disconnects a turn.
		if (options.signal) await setImmediate();
		if (options.signal?.aborted) break;
		const pending: ImportedContact[] = [];
		let changed: string | undefined;
		async function record(result: SaveResult) {
			const id = await reportSave(ctx, report, result, actor);
			changed ??= id;
		}
		async function flush() {
			if (!pending.length) return;
			const results = await saveNewContacts(ctx, pending, actor, preferences);
			for (const result of results) await record(result);
			pending.length = 0;
		}
		for (const contact of part) {
			const decision = decisions.get(contact.position);
			if (!decision || decision.action === "skip") {
				report.skipped.push(contact.position);
				continue;
			}
			chooseOrganizations(contact, decision);
			if (decision.action === "new" && !containsNul(contact)) pending.push(contact);
			else {
				// A merge must see preceding writes, and may change names used by later imports.
				await flush();
				const target = decision.action === "merge" ? decision.personId : null;
				await record(await saveContact(ctx, contact, target, actor, preferences));
			}
		}
		await flush();
		// A person event invalidates the entire people, organizations and tags query families.
		if (changed) ctx.events.publish({ type: "person", personId: changed });
	}
	return readTransaction(ctx.db, async (tx) => ({
		...report,
		created: await refreshImportLinks(tx, report.created),
		merged: await refreshImportLinks(tx, report.merged),
	}));
}
