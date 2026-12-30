import { type ExpressionBuilder, expressionBuilder } from "kysely";
import { newId } from "../../shared/ids.ts";
import { type ReviewPayloads, reviewSubject } from "../../shared/review.ts";
import { GOOGLE_CONTACT_REVIEW_KINDS } from "../../shared/vocab.ts";
import type { Database, GoogleLinkTable, PersonTable, Queryable } from "../db/schema.ts";
import { chunk, groupBy, inChunks } from "../db/util.ts";
import { closeReviewItems, openReviewItem, reviewPayload } from "../domain/review.ts";
import { questionGroup } from "./contributors.ts";
import { readBaseline } from "./mapping.ts";
import { batchSize, type peopleApi, type Remote } from "./people.ts";
import { paused } from "./reset.ts";

type Link = Pick<GoogleLinkTable, "person_id" | "resource_name">;
type Other = NonNullable<ReviewPayloads["google_deleted"]["mergedWith"]>;

// An occupied resource cannot have a second google_link row. Keep a local
// reference for the restored person so sends and Stop use the normal shared
// question. Only the actual owner's name may go to Google.
const sharedPrefix = "shared:";
const sharedName = (name: string) => `${sharedPrefix}${newId()}:${name}`;

function sharedTarget(name: string) {
	return name.startsWith(sharedPrefix)
		? name.slice(name.indexOf(":", sharedPrefix.length) + 1)
		: null;
}

// Only the alias suffix participates in ownership checks. Keep Google's current
// name alongside the local link identity so Stop, backup and restore retain it.
function reserve(baseline: string, name: string) {
	return JSON.stringify({ ...readBaseline(baseline), sharedReservation: name });
}

function reservation(link: Pick<GoogleLinkTable, "resource_name" | "baseline_json">) {
	const target = sharedTarget(link.resource_name);
	if (!target) return;
	const { sharedReservation } = readBaseline(link.baseline_json);
	// Earlier backups contain only the alias. Its target can still redirect.
	const name = typeof sharedReservation === "string" ? sharedReservation : target;
	return { name, target, alias: link.resource_name };
}

export function hasSharedLinks() {
	const eb = expressionBuilder<Database>();
	return eb.exists(
		eb.selectFrom("google_link").select("resource_name").where("resource_name", ">=", sharedPrefix),
	);
}

function aliasRows(db: Queryable) {
	// Use the resource_name index to skip ordinary people/ links.
	return db
		.selectFrom("google_link")
		.select(["resource_name", "baseline_json"])
		.where("resource_name", ">=", sharedPrefix)
		.execute();
}

export async function sharedReservations(db: Queryable) {
	const reservations = [];
	for (const link of await aliasRows(db)) {
		const saved = reservation(link);
		if (saved) reservations.push(saved);
	}
	return groupBy(reservations, (saved) => saved.name);
}

export async function moveReservations(tx: Queryable, redirects: ReadonlyMap<string, string>) {
	if (!redirects.size) return;
	for (const link of await aliasRows(tx)) {
		const saved = reservation(link);
		if (!saved) continue;
		// A redirect of the shared name covers every alias. Evidence from
		// one folded contact's old name covers only that alias.
		const current = redirects.get(saved.name) ?? redirects.get(saved.alias);
		if (!current || current === saved.name) continue;
		await tx
			.updateTable("google_link")
			.set({ baseline_json: reserve(link.baseline_json, current) })
			.where("resource_name", "=", link.resource_name)
			.execute();
	}
}

/** Import and full reads count reservations, including stopped aliases. */
export async function linkedResourceNames(db: Queryable, only?: string) {
	const names = new Set((await sharedReservations(db)).keys());
	let query = db.selectFrom("google_link").select("resource_name");
	if (only !== undefined) query = query.where("resource_name", "=", only);
	for (const link of await query.execute()) names.add(link.resource_name);
	return names;
}

/** Once the other owner is gone, a Google redirect must not turn a pending
 * Stop/recreate decision into permission to send. Restored links already use
 * a local reference. Give a folded link the same protection. */
export async function detachSharedLink(
	db: Queryable,
	personId: string,
	name: string,
	shared: string,
	stopped: boolean,
) {
	if (name.startsWith(sharedPrefix)) return name;
	const link = await db
		.selectFrom("google_link")
		.select("baseline_json")
		.where("person_id", "=", personId)
		.where("resource_name", "=", name)
		.where("deleted_in_google", "=", stopped ? 1 : 0)
		.executeTakeFirst();
	if (!link) return;
	const alias = sharedName(name);
	const saved = await db
		.updateTable("google_link")
		.set({ resource_name: alias, baseline_json: reserve(link.baseline_json, shared) })
		.where("person_id", "=", personId)
		.where("resource_name", "=", name)
		.returning("resource_name")
		.executeTakeFirst();
	return saved?.resource_name;
}

export async function restoreSharedLink(
	db: Queryable,
	at: string,
	original: GoogleLinkTable,
	personId: string,
) {
	const link = {
		...original,
		resource_name: sharedName(original.resource_name),
		baseline_json: reserve(original.baseline_json, original.resource_name),
	};
	await db.insertInto("google_link").values(link).execute();
	if (!link.deleted_in_google)
		await askGoogle(db, at, link, {
			mergedWith: { personId, resourceName: original.resource_name },
		});
}

/** Resolve local references before sending resource names to Google. A
 * shared reference only resolves while its exact destination is occupied. */
export async function readLinkedCopies(
	db: Queryable,
	api: ReturnType<typeof peopleApi>,
	requested: ReadonlySet<string>,
) {
	const copies = new Map<string, Remote>();
	const aliases = new Map<string, string>();
	for (const name of requested) {
		const target = sharedTarget(name);
		if (target) aliases.set(name, target);
	}
	const targetsToRead = new Set([...requested].map((name) => aliases.get(name) ?? name));
	for (const batch of chunk([...targetsToRead], batchSize)) {
		for (const [name, remote] of await api.get(batch)) copies.set(name, remote);
	}
	if (aliases.size) {
		const occupied = await inChunks([...aliases.values()], (part) =>
			db
				.selectFrom("google_link")
				.select("resource_name")
				.where("resource_name", "in", part)
				.execute(),
		);
		const owners = new Set(occupied.map((row) => row.resource_name));
		for (const [alias, name] of aliases) {
			const remote = copies.get(name);
			if (remote && remote.resourceName === name && owners.has(name)) copies.set(alias, remote);
		}
		for (const name of aliases.values()) if (!requested.has(name)) copies.delete(name);
	}
	return copies;
}

// A new name can also be the destination of a link outside this batch. Only
// look beyond the requested links for renames and potentially destructive reviews.
export async function readLinkedContacts(
	db: Queryable,
	api: ReturnType<typeof peopleApi>,
	names: string[],
	protectMerged = false,
) {
	const requested = new Set(names);
	const copies = await readLinkedCopies(db, api, requested);
	const targets = new Set<string>();
	for (const remote of copies.values()) {
		if (protectMerged || !requested.has(remote.resourceName)) targets.add(remote.resourceName);
	}
	if (targets.size) {
		const query = db
			.selectFrom("google_link")
			.innerJoin("person", "person.id", "person_id")
			.select(["resource_name", "deleted_in_google", "baseline_json"])
			.where("person.status", "=", "active");
		// Stopping sends relinquishes a claim on a new name, but never
		// grants permission to delete that contact in a merge review.
		const active = await query.execute();
		const others = active
			.filter((link) => protectMerged || !paused(link))
			.map((link) => link.resource_name)
			.filter((name) => !requested.has(name) && !name.startsWith(sharedPrefix));
		for (const batch of chunk(others, batchSize)) {
			for (const [name, remote] of await api.get(batch)) {
				if (targets.has(remote.resourceName)) copies.set(name, remote);
			}
		}
	}
	return copies;
}

export function linkDestinations(copies: Map<string, Remote>) {
	return groupBy([...copies], ([, remote]) => remote.resourceName);
}

export async function planGoogleLinks(
	db: Queryable,
	copies: Map<string, Remote>,
	resuming?: string,
) {
	const groups = linkDestinations(copies);
	const names = [...copies.keys(), ...groups.keys()];
	const rows = await inChunks(names, (part) =>
		db
			.selectFrom("google_link")
			.innerJoin("person", "person.id", "google_link.person_id")
			.select(["resource_name", "person_id", "person.status", "deleted_in_google", "baseline_json"])
			.where("resource_name", "in", part)
			.execute(),
	);
	const byName = new Map(rows.map((row) => [row.resource_name, row]));
	const questions = new Set<string>();
	if (groups.size < copies.size) {
		const open = await inChunks(
			rows.map((row) => row.person_id),
			(part) =>
				db
					.selectFrom("review_item")
					.selectAll()
					.where("person_id", "in", part)
					.where("status", "=", "open")
					.where("kind", "=", "google_deleted")
					.execute(),
		);
		for (const row of open)
			if (row.person_id && reviewPayload(row, "google_deleted").mergedWith)
				questions.add(row.person_id);
	}
	return linkOwnership(groups, byName, questions, resuming);
}

type Owner = Link &
	Pick<GoogleLinkTable, "deleted_in_google" | "baseline_json"> &
	Pick<PersonTable, "status">;

// Decide every destination against the same snapshot. In particular, opening
// one shared question must not break a tie for the next link in this read.
export function linkOwnership(
	groups: ReturnType<typeof linkDestinations>,
	byName: ReadonlyMap<string, Owner>,
	questions: Set<string>,
	resuming?: string,
) {
	const active = new Map<string, Link>();
	const shared = new Map<string, Other>();
	const extras = new Set<string>();
	const protectedMerges = new Set<string>();
	for (const [resourceName, entries] of groups) {
		const links = entries.flatMap(([name]) => byName.get(name) ?? []);
		const live = links
			.filter((link) => link.status === "active" && !paused(link))
			.sort((a, b) => a.person_id.localeCompare(b.person_id));
		const returning = links.find((link) => link.resource_name === resuming && paused(link));
		const exact = byName.get(resourceName);
		const candidates =
			live.length > 1 ? live.filter((link) => !questions.has(link.person_id)) : live;
		let owner = exact;
		if (!owner && candidates.length === 1 && !candidates[0]?.resource_name.startsWith(sharedPrefix))
			owner = candidates[0];
		if (returning) live.push(returning);
		for (const link of live) {
			if (!owner && link.resource_name.startsWith(sharedPrefix)) continue;
			active.set(link.resource_name, link);
			if (link === owner) continue;
			// Stable presentation only. No one wins a tie by sort order.
			const other = owner ?? live.find((peer) => peer !== link);
			if (other) shared.set(link.resource_name, { personId: other.person_id, resourceName });
		}
		if (links.some((link) => link.status === "active")) {
			// A single-card answer can discover an existing merge question
			// even when the extra link was not among the requested names.
			if (exact?.status === "merged") protectedMerges.add(exact.person_id);
		} else {
			const extra = exact ?? (links.length === 1 ? links[0] : undefined);
			if (
				extra?.status === "merged" &&
				!extra.resource_name.startsWith(sharedPrefix) &&
				links.includes(extra)
			)
				extras.add(extra.resource_name);
		}
		for (const link of links)
			if (link.status === "merged" && !extras.has(link.resource_name))
				protectedMerges.add(link.person_id);
	}
	return { active, shared, extras, protectedMerges };
}

// Match the unique old name so an intervening merge or undo keeps the rename.
// The returned person id gates any pending write of that person's projection.
export async function moveGoogleLink(db: Queryable, at: string, from: string, to: string) {
	const saved = await db
		.updateTable("google_link")
		.set({ resource_name: to })
		.where("resource_name", "=", from)
		.returning("person_id")
		.executeTakeFirst();
	if (saved) {
		await moveReservations(db, new Map([[from, to]]));
		await closeReviewItems(
			db,
			at,
			{
				personId: saved.person_id,
				kind: GOOGLE_CONTACT_REVIEW_KINDS,
			},
			"dismissed",
			{ reason: "renamed" },
		);
	}
	return saved?.person_id;
}

export async function reconcileGoogleLinks(
	db: Queryable,
	at: string,
	copies: Map<string, Remote>,
	resuming?: string,
) {
	const plan = await planGoogleLinks(db, copies, resuming);
	let dismissed = 0;
	for (const id of plan.protectedMerges)
		dismissed += await closeReviewItems(
			db,
			at,
			{ subjectKey: reviewSubject.googleMerged(id) },
			"dismissed",
			{
				reason: "same_contact",
			},
		);
	for (const [name, link] of plan.active) {
		const mergedWith = plan.shared.get(name);
		const remote = copies.get(name);
		if (mergedWith) await askGoogle(db, at, link, { mergedWith });
		else if (remote && name !== remote.resourceName) {
			const personId = await moveGoogleLink(db, at, name, remote.resourceName);
			if (personId !== link.person_id) plan.active.delete(name);
		}
	}
	return { ...plan, dismissed };
}

export async function askGoogle(
	db: Queryable,
	at: string,
	link: Link,
	{
		conflict,
		update = false,
		members,
		mergedWith,
	}: {
		conflict?: ReviewPayloads["google_conflict"];
		update?: boolean;
		members?: Map<string, string[]>;
		mergedWith?: ReviewPayloads["google_deleted"]["mergedWith"];
	} = {},
) {
	const personId = link.person_id;
	const active = db.selectFrom("person").select("id").where("status", "=", "active");
	// When names converge, leave both links alone. Only the question changes.
	const matches = (eb: ExpressionBuilder<Database, "google_link">) =>
		eb.and([
			eb("resource_name", "=", link.resource_name),
			eb("person_id", "=", personId),
			eb("person_id", "in", active),
		]);
	const saved = mergedWith
		? await db.selectFrom("google_link").select("person_id").where(matches).executeTakeFirst()
		: await db
				.updateTable("google_link")
				.set({ last_error: conflict ? "conflict" : "" })
				.where(matches)
				.returning("person_id")
				.executeTakeFirst();
	if (!saved) return;
	await closeReviewItems(
		db,
		at,
		{
			personId,
			kind: GOOGLE_CONTACT_REVIEW_KINDS.filter(
				(kind) =>
					kind !== (!conflict ? "google_deleted" : update ? "google_update" : "google_conflict"),
			),
		},
		"dismissed",
		{ reason: "superseded" },
	);
	if (!conflict) {
		await openReviewItem(
			db,
			at,
			{
				kind: "google_deleted",
				subjectKey: reviewSubject.googleDeleted(personId),
				personId,
				payload: { resourceName: link.resource_name, mergedWith },
			},
			{ reopen: true },
		);
	} else {
		const subjectKey = update
			? reviewSubject.googleUpdate(personId)
			: reviewSubject.googleConflict(personId);
		const contributors = members
			? members.get(subjectKey)
			: await questionGroup(db, { personId, subjectKey });
		await openReviewItem(
			db,
			at,
			{
				kind: update ? "google_update" : "google_conflict",
				subjectKey,
				personId,
				payload: { ...conflict, contributors },
			},
			{ reopen: true },
		);
	}
}
