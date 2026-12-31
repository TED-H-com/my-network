import { createHash } from "node:crypto";
import type { Contacted, PeopleQuery, PersonList } from "../../shared/api.ts";
import { matchKey } from "../../shared/bilingual.ts";
import { completeNameParts, type PersonEdit, type PersonSave } from "../../shared/edit.ts";
import { AppError } from "../../shared/errors.ts";
import { localDate, newId } from "../../shared/ids.ts";
import type { PersonDetail } from "../../shared/model.ts";
import type { OrgKind } from "../../shared/vocab.ts";
import type { AppContext } from "../context.ts";
import type { Db, Queryable } from "../db/schema.ts";
import { containsPattern, likeEscaped, readTransaction, writeTransaction } from "../db/util.ts";
import { currentMerge, recordChange } from "./changelog.ts";
import { nextUpdatedAt } from "./edit-version.ts";
import { currentPersonId } from "./merge.ts";
import {
	type Grouped,
	groupedNames,
	type ListOptions,
	listPage,
	nameOrder,
	type Prefer,
} from "./name-groups.ts";
import { loadPersonDetails, loadPersonSummaries, snapshotPersonEdit } from "./people-read.ts";
import { applyPersonEdit } from "./person-edit.ts";
import { defaultRegion, readSetting } from "./settings.ts";

/**
 * Finding people: the contact list, keyword search and the filters behind them. Natural-language
 * search and the MCP tools build the same `PeopleFilter`, so every way of asking gives the same
 * answer for the same question.
 */

export interface PeopleFilter {
	/** Every term must appear somewhere in what is stored about the person. */
	terms: string[];
	/** Groups of alternatives: of each group, at least one must appear. */
	anyOf: string[][];
	/** The person carries all of these tags. */
	tagIds: string[];
	organizationId: string | null;
	/** Has or had a role at an organisation of one of these kinds. Empty: no condition. */
	orgKinds: OrgKind[];
	status: "active" | "archived";
	self: "exclude" | "include" | "only";
	followup: "any" | "due" | "scheduled";
	face: "any" | "with" | "without";
	receivedFrom: string | null;
	receivedTo: string | null;
	/** Last in touch within these dates (inclusive). */
	contactedFrom: string | null;
	contactedTo: string | null;
	/** Never in touch, or not since before this date. */
	notContactedSince: string | null;
}

export function emptyFilter(): PeopleFilter {
	return {
		terms: [],
		anyOf: [],
		tagIds: [],
		organizationId: null,
		orgKinds: [],
		status: "active",
		self: "exclude",
		followup: "any",
		face: "any",
		receivedFrom: null,
		receivedTo: null,
		contactedFrom: null,
		contactedTo: null,
		notContactedSince: null,
	};
}

/**
 * Splits what the owner typed into search terms. Words are separated by spaces; each is folded
 * the same way the stored search text is, so case, width and punctuation never matter
 * ("0912-345-678" finds "0912 345 678", "ＡＢＣ" finds "abc").
 */
export function searchTerms(text: string): string[] {
	const terms = text
		.split(/\s+/u)
		.map(matchKey)
		.filter((term) => term !== "");
	// The length of q bounds the number of terms. Every distinct word is required.
	return [...new Set(terms)];
}

/**
 * Folds groups of alternative words like the terms. A group in which no word is left after
 * folding asks for nothing and is dropped, rather than matching nobody.
 */
export function searchGroups(groups: readonly (readonly string[])[]): string[][] {
	return groups
		.map((group) => [...new Set(group.map(matchKey).filter((word) => word !== ""))])
		.filter((group) => group.length > 0);
}

export function filterFromQuery(query: PeopleQuery): PeopleFilter {
	return {
		terms: searchTerms(query.q),
		anyOf: searchGroups(query.any),
		tagIds: query.tagIds,
		organizationId: query.organizationId ?? null,
		orgKinds: query.orgKinds,
		status: query.status,
		self: query.self,
		followup: query.followup,
		face: query.face,
		receivedFrom: query.receivedFrom ?? null,
		receivedTo: query.receivedTo ?? null,
		contactedFrom: query.contactedFrom ?? null,
		contactedTo: query.contactedTo ?? null,
		notContactedSince: query.notContactedSince ?? null,
	};
}

interface MatchRow {
	id: string;
	name_local: string;
	name_latin: string;
	created_at: string;
	updated_at: string;
	last_contacted_date: string | null;
	next_followup_date: string | null;
}

/** Shared predicates for the full contact list and the overview. */
function matchPeople(db: Queryable, filter: PeopleFilter, today: string) {
	let select = db
		.selectFrom("person")
		.select([
			"person.id as id",
			"person.name_local as name_local",
			"person.name_latin as name_latin",
			"person.created_at as created_at",
			"person.updated_at as updated_at",
			"person.last_contacted_date as last_contacted_date",
			"person.next_followup_date as next_followup_date",
		])
		.where("person.status", "=", filter.status);

	if (filter.self === "exclude") select = select.where("person.is_self", "=", 0);
	if (filter.self === "only") select = select.where("person.is_self", "=", 1);
	for (const term of filter.terms) {
		select = select.where(likeEscaped("person.search_text", containsPattern(term)));
	}
	for (const group of filter.anyOf) {
		if (group.length === 0) continue;
		const patterns = group.map(containsPattern);
		select = select.where((eb) =>
			eb.or(patterns.map((pattern) => likeEscaped("person.search_text", pattern))),
		);
	}
	for (const tagId of new Set(filter.tagIds)) {
		select = select.where((eb) =>
			eb.exists(
				eb
					.selectFrom("person_tag")
					.select("person_tag.tag_id")
					.whereRef("person_tag.person_id", "=", "person.id")
					.where("person_tag.tag_id", "=", tagId),
			),
		);
	}
	if (filter.organizationId !== null) {
		const organizationId = filter.organizationId;
		select = select.where((eb) =>
			eb.exists(
				eb
					.selectFrom("identity")
					.select("identity.id")
					.whereRef("identity.person_id", "=", "person.id")
					.where("identity.organization_id", "=", organizationId),
			),
		);
	}
	if (filter.orgKinds.length > 0) {
		const kinds = filter.orgKinds;
		select = select.where((eb) =>
			eb.exists(
				eb
					.selectFrom("identity")
					.innerJoin("organization", "organization.id", "identity.organization_id")
					.select("identity.id")
					.whereRef("identity.person_id", "=", "person.id")
					.where("organization.kind", "in", kinds),
			),
		);
	}
	if (filter.contactedFrom !== null) {
		select = select.where("person.last_contacted_date", ">=", filter.contactedFrom);
	}
	if (filter.contactedTo !== null) {
		select = select.where("person.last_contacted_date", "<=", filter.contactedTo);
	}
	if (filter.notContactedSince !== null) {
		const since = filter.notContactedSince;
		select = select.where((eb) =>
			eb.or([
				eb("person.last_contacted_date", "is", null),
				eb("person.last_contacted_date", "<", since),
			]),
		);
	}
	if (filter.followup === "due") {
		select = select.where("person.next_followup_date", "<=", today);
	} else if (filter.followup === "scheduled") {
		select = select.where("person.next_followup_date", "is not", null);
	}
	if (filter.face !== "any") {
		select = select.where((eb) => {
			const hasFace = eb.exists(
				eb.selectFrom("face").select("face.id").whereRef("face.person_id", "=", "person.id"),
			);
			return filter.face === "with" ? hasFace : eb.not(hasFace);
		});
	}
	if (filter.receivedFrom !== null || filter.receivedTo !== null) {
		const { receivedFrom, receivedTo } = filter;
		select = select.where((eb) => {
			let cards = eb
				.selectFrom("card")
				.select("card.id")
				.whereRef("card.person_id", "=", "person.id")
				.where("card.status", "=", "confirmed");
			if (receivedFrom !== null) cards = cards.where("card.received_date", ">=", receivedFrom);
			if (receivedTo !== null) cards = cards.where("card.received_date", "<=", receivedTo);
			return eb.exists(cards);
		});
	}
	return select;
}

export async function countPeopleWithFaces(db: Queryable, today: string) {
	const row = await matchPeople(db, { ...emptyFilter(), face: "with" }, today)
		.clearSelect()
		.select((eb) => eb.fn.countAll<number>().as("total"))
		.executeTakeFirstOrThrow();
	return Number(row.total);
}

// SQL orders ISO dates exactly, but cannot reproduce both filing collators.
// Only the last date can extend beyond the limit. Keep its best names as
// subsequent pages arrive, never sorting or retaining the whole tie.
const TIE_PAGE = 200;
export async function dashboardPeople(
	db: Queryable,
	today: string,
	sort: "recent" | "followup",
	limit: number,
	prefer: Prefer,
) {
	const filter = emptyFilter();
	if (sort === "followup") filter.followup = "due";
	const date = sort === "recent" ? "updated_at" : "next_followup_date";
	const query = matchPeople(db, filter, today);
	const first = await query
		.select((eb) => eb.fn.countAll<number>().over().as("total"))
		.orderBy(date, sort === "recent" ? "desc" : "asc")
		.orderBy("id")
		.limit(limit)
		.execute();
	const total = Number(first[0]?.total ?? 0);
	const best = sortMatches(first, sort, prefer);
	const boundary = first.at(-1);
	const cutoff = boundary?.[date];
	if (boundary && cutoff != null && total > limit) {
		const byName = nameOrder(prefer);
		let after = boundary.id;
		for (;;) {
			const page = await query
				.where(date, "=", cutoff)
				.where("id", ">", after)
				.orderBy("id")
				.limit(TIE_PAGE)
				.execute();
			for (const row of page) {
				after = row.id;
				const index = best.findIndex(
					(current) => current[date] === cutoff && byName(row, current) < 0,
				);
				if (index >= 0) {
					best.pop();
					best.splice(index, 0, row);
				}
			}
			if (page.length < TIE_PAGE) break;
		}
	}
	return {
		total,
		items: await loadPersonSummaries(
			db,
			best.map((row) => row.id),
		),
	};
}

const byNullableDate = (a: string | null, b: string | null, direction: 1 | -1): number => {
	// People without a date always come last, whichever way the dates run.
	if (a === null || b === null) return a === b ? 0 : a === null ? 1 : -1;
	return a < b ? -direction : a > b ? direction : 0;
};

export function sortMatches(
	rows: MatchRow[],
	sort: PeopleQuery["sort"],
	prefer: Prefer,
): Grouped<MatchRow>[] {
	if (sort === "name") return groupedNames(rows, prefer);
	const byName = nameOrder(prefer);
	const sorted = [...rows];
	switch (sort) {
		case "added":
			return sorted.sort((a, b) => byNullableDate(a.created_at, b.created_at, -1) || byName(a, b));
		case "recent":
			return sorted.sort(
				(a, b) =>
					(a.updated_at < b.updated_at ? 1 : a.updated_at > b.updated_at ? -1 : 0) || byName(a, b),
			);
		case "last_contacted":
			return sorted.sort(
				(a, b) => byNullableDate(a.last_contacted_date, b.last_contacted_date, -1) || byName(a, b),
			);
		case "followup":
			return sorted.sort(
				(a, b) => byNullableDate(a.next_followup_date, b.next_followup_date, 1) || byName(a, b),
			);
	}
}

type ListContext = Pick<AppContext, "db" | "now" | "config">;

/** Ids of everyone a filter selects, in the requested order. For exports and bulk actions. */
export async function findPeopleIds(
	ctx: ListContext,
	filter: PeopleFilter,
	sort: PeopleQuery["sort"] = "name",
): Promise<string[]> {
	return (await sortedMatches(ctx, filter, sort)).map((row) => row.id);
}

async function sortedMatches(ctx: ListContext, filter: PeopleFilter, sort: PeopleQuery["sort"]) {
	const today = localDate(ctx.config.timeZone, ctx.now());
	const prefer = await preferredScript(ctx.db);
	return sortMatches(await matchPeople(ctx.db, filter, today).execute(), sort, prefer);
}

export async function preferredScript(db: Queryable): Promise<Prefer> {
	return (await readSetting(db, "preferences")).language === "en" ? "latin" : "local";
}

export async function listPeopleByFilter(
	ctx: ListContext,
	filter: PeopleFilter,
	options: ListOptions & { sort: PeopleQuery["sort"] },
): Promise<PersonList> {
	const rows = await sortedMatches(ctx, filter, options.sort);
	const page = listPage(rows, options);
	const people = await loadPersonSummaries(
		ctx.db,
		page.items.map((row) => row.id),
	);
	return {
		...page,
		items: people.map((person, i) => ({ ...person, group: page.items[i]?.group })),
	};
}

export function listPeople(ctx: ListContext, query: PeopleQuery): Promise<PersonList> {
	return readTransaction(ctx.db, (db) =>
		listPeopleByFilter({ ...ctx, db }, filterFromQuery(query), query),
	);
}

/**
 * The complete picture of one person. An id that was merged into another record answers with
 * that record, so old links and bookmarks keep working.
 */
export async function getPerson(db: Queryable, id: string): Promise<PersonDetail> {
	const [detail] = await loadPersonDetails(db, [await currentPersonId(db, id)]);
	if (detail === undefined) throw new AppError("not_found", "Person not found");
	if (id !== detail.id) {
		const merge = await currentMerge(db, id, "merge");
		if (merge) detail.mergeId = merge.group_id;
	}
	return detail;
}

/** Include merge resolution in the snapshot. Call getPerson directly inside an existing transaction. */
export function readPersonSnapshot(db: Db, id: string) {
	return readTransaction(db, (tx) => getPerson(tx, id));
}

/** Compare the parsed creation edit, before storage assigns row ids or cleans up fields. */
function creationHash(edit: Omit<PersonEdit, "familyName" | "givenName">): string {
	const json = JSON.stringify(edit, (_, value: unknown) => {
		if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
		const fields = value as Record<string, unknown>;
		return Object.fromEntries(
			Object.keys(fields)
				.sort()
				.map((key) => [key, fields[key]]),
		);
	});
	return createHash("sha256").update(json, "utf8").digest("hex");
}

/** Creates (`personId` null) or saves a person from the edit form. */
export async function savePerson(
	ctx: Pick<AppContext, "db" | "now">,
	personId: string | null,
	save: PersonSave,
	actor: string,
): Promise<PersonDetail> {
	const savedId = await persistPerson(ctx, personId, save, actor);
	return readPersonSnapshot(ctx.db, savedId);
}

/** Commit the edit and return its ID for callers with their own post-commit read. */
export async function persistPerson(
	ctx: Pick<AppContext, "db" | "now">,
	personId: string | null,
	save: PersonSave,
	actor: string,
): Promise<string> {
	const at = ctx.now().toISOString();
	const creation =
		personId === null && save.clientKey !== undefined
			? { key: save.clientKey, hash: creationHash(completeNameParts(save.edit)) }
			: null;
	async function persist(tx: Queryable) {
		if (creation !== null) {
			const prior = await tx
				.selectFrom("person")
				.select(["id", "client_key_hash"])
				.where("client_key", "=", creation.key)
				.executeTakeFirst();
			if (prior) {
				if (prior.client_key_hash === creation.hash) return prior.id;
				// Earlier clients could not send parts and older fingerprints omit them.
				const { familyName, givenName, ...legacy } = completeNameParts(save.edit);
				if (
					!familyName.local &&
					!familyName.latin &&
					!givenName.local &&
					!givenName.latin &&
					prior.client_key_hash === creationHash(legacy)
				)
					return prior.id;
				throw new AppError("conflict", "This key was already used to create a contact", {
					details: { reason: "client_key_reused", personId: prior.id },
				});
			}
		}
		const result = await applyPersonEdit(tx, at, personId, save.edit, {
			creation,
			actor,
			action: personId === null ? "create" : "update",
			defaultRegion: await defaultRegion(tx),
			baseUpdatedAt: save.baseUpdatedAt,
		});
		return result.personId;
	}
	// Serialize the lookup and insert across processes, including SQLite's first read.
	return writeTransaction(ctx.db, persist);
}

/** Which record is the owner's own profile. Null until it is created, and while it is archived. */
export async function findSelfId(db: Queryable): Promise<string | null> {
	const row = await db
		.selectFrom("person")
		.select("id")
		.where("is_self", "=", 1)
		.where("status", "=", "active")
		.orderBy("id")
		.executeTakeFirst();
	return row?.id ?? null;
}

/** The owner's own profile, whose roles are "my cards". */
export function getSelf(db: Db): Promise<PersonDetail | null> {
	return readTransaction(db, async (tx) => {
		const id = await findSelfId(tx);
		return id === null ? null : getPerson(tx, id);
	});
}

/** Records that the owner was in touch today (or on the given day). */
export async function markContacted(
	ctx: Pick<AppContext, "db" | "now" | "config">,
	personId: string,
	date: string | null,
	actor: string,
	followup?: Contacted["followup"],
): Promise<PersonDetail> {
	await recordContact(ctx, personId, date, actor, followup);
	return readPersonSnapshot(ctx.db, personId);
}

/** Commit the contact date and any reminder change before reading the response. */
export async function recordContact(
	ctx: Pick<AppContext, "db" | "now" | "config">,
	personId: string,
	date: string | null,
	actor: string,
	followup?: Contacted["followup"],
): Promise<void> {
	const day = date ?? localDate(ctx.config.timeZone, ctx.now());
	const at = ctx.now().toISOString();
	await ctx.db.transaction().execute(async (tx) => {
		const person = await tx
			.selectFrom("person")
			.select(["status", "last_contacted_date", "updated_at"])
			.where("id", "=", personId)
			.executeTakeFirst();
		if (person === undefined) throw new AppError("not_found", "Person not found");
		if (person.status === "merged") {
			throw new AppError("conflict", "This person was merged into another one");
		}
		await tx
			.updateTable("person")
			.set({ last_contacted_date: day, updated_at: nextUpdatedAt(at, person.updated_at) })
			.where("id", "=", personId)
			.execute();
		const groupId = newId();
		await recordChange(tx, at, {
			groupId,
			actor,
			entityType: "person",
			entityId: personId,
			action: "contacted",
			before: { lastContactedDate: person.last_contacted_date },
			after: { lastContactedDate: day },
		});

		// Read after the contact update holds the row until commit. A reschedule that
		// landed first must survive, even if only the reminder text changed.
		if (!followup) return;
		const edit = await snapshotPersonEdit(tx, personId);
		if (edit?.nextFollowupDate !== followup.date || edit.nextFollowupNote !== followup.note) return;
		await applyPersonEdit(
			tx,
			at,
			personId,
			{
				...edit,
				nextFollowupDate: null,
				nextFollowupNote: "",
			},
			{ actor, groupId, action: "update", defaultRegion: await defaultRegion(tx) },
		);
	});
}
