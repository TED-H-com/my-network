import { sql } from "kysely";
import type { TagSave, TagUpdate } from "../../shared/api.ts";
import { matchKey } from "../../shared/bilingual.ts";
import { PERSON_LIMITS, type TagEdit } from "../../shared/edit.ts";
import { AppError } from "../../shared/errors.ts";
import { newId } from "../../shared/ids.ts";
import type { Tag, TagWithCount } from "../../shared/model.ts";
import { tagLookup } from "../../shared/tag-match.ts";
import { DEFAULT_RELATIONSHIP_TAGS, TAG_CATEGORIES, type TagCategory } from "../../shared/vocab.ts";
import type { AppContext } from "../context.ts";
import type { Queryable, TagTable } from "../db/schema.ts";
import { inChunks } from "../db/util.ts";
import { recordChange } from "./changelog.ts";
import { refreshPeople } from "./people-read.ts";

/**
 * Tags: the owner's own vocabulary for sorting people (industry, function, region, expertise,
 * relationship, or anything else). A tag is one row; renaming it renames it for everyone.
 */

type Ctx = Pick<AppContext, "db" | "now">;

const toTag = (row: TagTable): Tag => ({ id: row.id, name: row.name, category: row.category });

// A legacy tag may have a uniqueness suffix when both spellings existed before folding.
// Strip it even if the other tag has since been deleted or renamed.
export const tagNameKey = sql<string>`replace(name_key, ${"\n"} || id, '')`;

async function findByName(
	db: Queryable,
	category: TagCategory,
	name: string,
): Promise<TagTable | undefined> {
	const matches = await db
		.selectFrom("tag")
		.selectAll()
		.where("category", "=", category)
		.where(tagNameKey, "=", matchKey(name))
		.execute();
	return tagLookup(matches)({ category, name });
}

/** Check every choice before cleaning duplicates or creating any typed tags. */
export async function checkTagSelections(db: Queryable, tags: TagEdit[]) {
	const selections = tags.flatMap(({ selectedId, name, category }) =>
		selectedId ? [{ selectedId, name, category }] : [],
	);
	const ids = selections.map((tag) => tag.selectedId);
	const rows = await inChunks(ids, (part) =>
		db.selectFrom("tag").select(["id", "name", "category"]).where("id", "in", part).execute(),
	);
	const current = new Map(rows.map((row) => [row.id, row]));
	for (const { selectedId, name, category } of selections) {
		const stored = current.get(selectedId);
		if (stored?.name !== name || stored.category !== category) {
			throw new AppError("conflict", "A selected tag changed or no longer exists", {
				details: {
					reason: "selected_tag_changed",
					tagId: selectedId,
					name,
					stored: stored ?? null,
				},
			});
		}
	}
}

/** The tag with this name in this category, created when it does not exist yet. */
export async function ensureTag(db: Queryable, at: string, tag: TagSave): Promise<Tag> {
	const name = validTagName(tag.name);
	const existing = await findByName(db, tag.category, name);
	return existing === undefined ? insertTag(db, at, tag) : toTag(existing);
}

async function insertTag(db: Queryable, at: string, tag: TagSave): Promise<Tag> {
	const row = tagRow(at, tag);
	await db.insertInto("tag").values(row).execute();
	return toTag(row);
}

export function validTagName(raw: string) {
	const name = raw.trim();
	if (name === "" || matchKey(name) === "") throw new AppError("bad_request", "A tag needs a name");
	return name;
}

export function tagRow(at: string, tag: TagSave): TagTable {
	const name = tag.name.trim();
	return {
		id: newId(),
		name,
		name_key: matchKey(name),
		category: tag.category,
		created_at: at,
	};
}

/**
 * The usual relationship tags, offered on a new installation. Runs once: deleted ones stay
 * deleted, and a tag the owner already has under one of these names is left as they spelled it.
 *
 * Every row is written so that finding it there is no error. Two servers that start on one fresh
 * database at the same moment both get this far, and the second one adds nothing.
 */
export async function seedDefaultTags(db: Queryable, at: string): Promise<void> {
	const marker = await db
		.selectFrom("setting")
		.select("key")
		.where("key", "=", "seed.tags")
		.executeTakeFirst();
	if (marker !== undefined) return;
	for (const name of DEFAULT_RELATIONSHIP_TAGS) {
		await db
			.insertInto("tag")
			.values({
				id: newId(),
				name,
				name_key: matchKey(name),
				category: "relationship",
				created_at: at,
			})
			.onConflict((conflict) => conflict.columns(["category", "name_key"]).doNothing())
			.execute();
	}
	await db
		.insertInto("setting")
		.values({ key: "seed.tags", value_json: JSON.stringify({ at }), updated_at: at })
		.onConflict((conflict) => conflict.column("key").doNothing())
		.execute();
}

const CATEGORY_ORDER = new Map<string, number>(TAG_CATEGORIES.map((name, index) => [name, index]));

/** Every tag with the number of people who carry it (archived and merged people not counted). */
export async function listTags(db: Queryable): Promise<TagWithCount[]> {
	const [tags, counts] = await Promise.all([
		db.selectFrom("tag").selectAll().execute(),
		db
			.selectFrom("person_tag")
			.innerJoin("person", "person.id", "person_tag.person_id")
			.select(["person_tag.tag_id as tag_id", (eb) => eb.fn.countAll<number>().as("count")])
			.where("person.status", "=", "active")
			.groupBy("person_tag.tag_id")
			.execute(),
	]);
	const countByTag = new Map(counts.map((row) => [row.tag_id, Number(row.count)]));
	const collator = new Intl.Collator("zh-TW", { numeric: true, sensitivity: "base" });
	return tags
		.map((row) => ({ ...toTag(row), personCount: countByTag.get(row.id) ?? 0 }))
		.sort(
			(a, b) =>
				(CATEGORY_ORDER.get(a.category) ?? 0) - (CATEGORY_ORDER.get(b.category) ?? 0) ||
				b.personCount - a.personCount ||
				collator.compare(a.name, b.name),
		);
}

async function loadTag(db: Queryable, id: string): Promise<TagTable> {
	const row = await db.selectFrom("tag").selectAll().where("id", "=", id).executeTakeFirst();
	if (row === undefined) throw new AppError("not_found", "Tag not found");
	return row;
}

async function peopleWithTag(db: Queryable, tagId: string): Promise<string[]> {
	const rows = await db
		.selectFrom("person_tag")
		.select("person_id")
		.where("tag_id", "=", tagId)
		.execute();
	return rows.map((row) => row.person_id);
}

export async function createTag(ctx: Ctx, tag: TagSave, actor: string): Promise<Tag> {
	const at = ctx.now().toISOString();
	return ctx.db.transaction().execute(async (tx) => {
		const existing = await findByName(tx, tag.category, tag.name);
		if (existing !== undefined) {
			throw new AppError("conflict", "A tag with this name already exists in this category", {
				details: { tagId: existing.id },
			});
		}
		const created = await ensureTag(tx, at, tag);
		await recordChange(tx, at, {
			groupId: newId(),
			actor,
			entityType: "tag",
			entityId: created.id,
			action: "create",
			after: created,
		});
		return created;
	});
}

/**
 * Renames a tag or moves it to another category. When that name is already taken the save is
 * refused with the id of the tag that has it, so the owner can choose to merge the two.
 */
export async function updateTag(ctx: Ctx, id: string, tag: TagUpdate, actor: string): Promise<Tag> {
	const at = ctx.now().toISOString();
	return ctx.db.transaction().execute(async (tx) => {
		const stored = await loadTag(tx, id);
		// Writers take turns on both backends. Compare inside the transaction, even for a no-op.
		const { base } = tag;
		if (base !== null && (base.name !== stored.name || base.category !== stored.category)) {
			throw new AppError("conflict", "This tag changed while you were editing.", {
				details: { reason: "tag_changed", stored: toTag(stored) },
			});
		}
		const name = tag.name.trim();
		if (stored.name === name && stored.category === tag.category) return toTag(stored);
		// Two legacy spellings of one name may coexist (see search-fold.ts). Respelling either
		// within that group adds no new clash; only the other tag's exact name does.
		const respelling = stored.category === tag.category && matchKey(stored.name) === matchKey(name);
		const clash = await findByName(tx, tag.category, name);
		if (clash !== undefined && clash.id !== id && (!respelling || clash.name === name)) {
			throw new AppError("conflict", "A tag with this name already exists in this category", {
				details: { tagId: clash.id },
			});
		}
		await tx
			.updateTable("tag")
			.set({
				name,
				name_key: respelling ? stored.name_key : matchKey(name),
				category: tag.category,
			})
			.where("id", "=", id)
			.execute();
		await recordChange(tx, at, {
			groupId: newId(),
			actor,
			entityType: "tag",
			entityId: id,
			action: "update",
			before: toTag(stored),
			after: { id, name, category: tag.category },
		});
		await refreshPeople(tx, at, await peopleWithTag(tx, id));
		return { id, name, category: tag.category };
	});
}

/**
 * Two tags that mean the same thing become one: everyone who carried the merged tag now carries
 * the kept one. The change log keeps who carried the merged tag.
 */
export async function mergeTags(
	ctx: Ctx,
	keptId: string,
	mergedId: string,
	actor: string,
): Promise<Tag> {
	if (keptId === mergedId) throw new AppError("bad_request", "A tag cannot be merged into itself");
	const at = ctx.now().toISOString();
	return ctx.db.transaction().execute(async (tx) => {
		const kept = await loadTag(tx, keptId);
		const merged = await loadTag(tx, mergedId);
		const carriers = await tx
			.selectFrom("person_tag")
			.selectAll()
			.where("tag_id", "=", mergedId)
			.execute();
		for (const link of carriers) {
			await tx
				.insertInto("person_tag")
				.values({ ...link, tag_id: keptId })
				.onConflict((conflict) => {
					const existing = conflict.columns(["person_id", "tag_id"]);
					// Own links win. Between copies, only the earlier merge's UUIDv7 marker wins.
					return link.copied_by_merge === null
						? existing
								.doUpdateSet({
									copied_by_merge: null,
									source: link.source,
									created_at: link.created_at,
								})
								.where("person_tag.copied_by_merge", "is not", null)
						: existing
								.doUpdateSet({ copied_by_merge: link.copied_by_merge })
								.where("person_tag.copied_by_merge", ">", link.copied_by_merge);
				})
				.execute();
		}
		await tx.deleteFrom("person_tag").where("tag_id", "=", mergedId).execute();
		await tx.deleteFrom("tag").where("id", "=", mergedId).execute();
		await recordChange(tx, at, {
			groupId: newId(),
			actor,
			entityType: "tag",
			entityId: keptId,
			action: "merge",
			before: { merged: toTag(merged), personIds: carriers.map((link) => link.person_id) },
			after: { kept: toTag(kept) },
		});
		await refreshPeople(
			tx,
			at,
			carriers.map((link) => link.person_id),
		);
		return toTag(kept);
	});
}

/** Removes a tag from everyone and deletes it. The change log keeps who carried it. */
export async function deleteTag(ctx: Ctx, id: string, actor: string): Promise<void> {
	const at = ctx.now().toISOString();
	await ctx.db.transaction().execute(async (tx) => {
		const stored = await loadTag(tx, id);
		const personIds = await peopleWithTag(tx, id);
		await tx.deleteFrom("person_tag").where("tag_id", "=", id).execute();
		await tx.deleteFrom("tag").where("id", "=", id).execute();
		await recordChange(tx, at, {
			groupId: newId(),
			actor,
			entityType: "tag",
			entityId: id,
			action: "delete",
			before: { tag: toTag(stored), personIds },
		});
		await refreshPeople(tx, at, personIds);
	});
}

export interface TagPeopleResult {
	tag: Tag;
	/** People whose tags actually changed. */
	changed: string[];
}

export function tagLimitError(atLimit: number) {
	return new AppError("conflict", `Each person can have up to ${PERSON_LIMITS.tags} tags.`, {
		details: { reason: "tag_limit", limit: PERSON_LIMITS.tags, atLimit },
	});
}

async function checkTagCapacity(db: Queryable, ids: readonly string[]) {
	const full = await inChunks(ids, (part) =>
		db
			.selectFrom("person_tag")
			.select("person_id")
			.where("person_id", "in", part)
			.groupBy("person_id")
			.having((eb) => eb.fn.countAll(), ">=", PERSON_LIMITS.tags)
			.execute(),
	);
	if (full.length) throw tagLimitError(full.length);
}

/**
 * Adds one tag to several people, or takes it off them. People who already have it (or do not
 * have it) are left as they are; merged records are refused.
 */
export async function tagPeople(
	db: Queryable,
	at: string,
	personIds: readonly string[],
	tag: TagSave,
	action: "add" | "remove",
	change: { actor: string; source?: "user" | "ai"; groupId?: string },
): Promise<TagPeopleResult> {
	const ids = [...new Set(personIds)];
	const people = await inChunks(ids, (part) =>
		db.selectFrom("person").select(["id", "status"]).where("id", "in", part).execute(),
	);
	if (people.length !== ids.length) throw new AppError("not_found", "Person not found");
	if (people.some((person) => person.status === "merged")) {
		throw new AppError("conflict", "One of these people was merged into another one");
	}

	const name = action === "add" ? validTagName(tag.name) : tag.name.trim();
	const existing = await findByName(db, tag.category, name);
	if (action === "remove" && existing === undefined) {
		return { tag: { id: "", name, category: tag.category }, changed: [] };
	}
	let changed = ids;
	if (existing !== undefined) {
		const rows = await inChunks(ids, (part) =>
			db
				.selectFrom("person_tag")
				.select("person_id")
				.where("tag_id", "=", existing.id)
				.where("person_id", "in", part)
				.execute(),
		);
		const holders = new Set(rows.map((row) => row.person_id));
		changed = ids.filter((id) => (action === "add" ? !holders.has(id) : holders.has(id)));
	}
	if (action === "add") await checkTagCapacity(db, changed);
	const target = existing === undefined ? await insertTag(db, at, tag) : toTag(existing);
	if (changed.length === 0) return { tag: target, changed };

	if (action === "add") {
		for (const personId of changed) {
			await db
				.insertInto("person_tag")
				.values({
					person_id: personId,
					tag_id: target.id,
					source: change.source ?? "user",
					created_at: at,
				})
				.execute();
		}
	} else {
		await inChunks(changed, async (part) => {
			await db
				.deleteFrom("person_tag")
				.where("tag_id", "=", target.id)
				.where("person_id", "in", part)
				.execute();
			return [];
		});
	}
	const groupId = change.groupId ?? newId();
	for (const personId of changed) {
		await recordChange(db, at, {
			groupId,
			actor: change.actor,
			entityType: "person",
			entityId: personId,
			action: action === "add" ? "tag_added" : "tag_removed",
			after: { tag: target, source: change.source ?? "user" },
		});
	}
	await refreshPeople(db, at, changed);
	return { tag: target, changed };
}

export async function bulkTag(
	ctx: Ctx,
	personIds: readonly string[],
	tag: TagSave,
	action: "add" | "remove",
	actor: string,
): Promise<TagPeopleResult> {
	const at = ctx.now().toISOString();
	return ctx.db.transaction().execute((tx) => tagPeople(tx, at, personIds, tag, action, { actor }));
}
