import { stat, statfs } from "node:fs/promises";
import { sql } from "kysely";
import {
	cardsQuerySchema,
	DASHBOARD_UPCOMING_DAYS,
	type Dashboard,
	type Followup,
	type StorageInfo,
} from "../../shared/api.ts";
import { addDays, localDate } from "../../shared/ids.ts";
import type { AppContext } from "../context.ts";
import { inChunks, readTransaction } from "../db/util.ts";
import { countUnreadCards, listCards } from "./cards.ts";
import { emptyFilter, findPeopleIds, findSelfId, listPeopleByFilter } from "./people.ts";
import { loadPersonSummaries } from "./people-read.ts";
import { countOpenReviewItems } from "./review.ts";
import { pairUpdatesForCounts } from "./review-pairs.ts";
import { getAiSettingsView } from "./settings.ts";

/**
 * The first screen and the storage section of the settings: what there is, and what is waiting
 * for the owner. Every number that leads to a list is counted the way that list selects, so the
 * dashboard never promises more or fewer than the owner finds behind it.
 */

/** Entries in each of the dashboard's short lists. The counts beside them say how many there are. */
export const DASHBOARD_LIST_LENGTH = 6;

type DashboardContext = Pick<AppContext, "db" | "now" | "config" | "faceModels">;

export function getDashboard(ctx: DashboardContext): Promise<Dashboard> {
	return readTransaction(ctx.db, (db) => readDashboard({ ...ctx, db }));
}

async function readDashboard(ctx: DashboardContext): Promise<Dashboard> {
	const { db } = ctx;
	const today = localDate(ctx.config.timeZone, ctx.now());
	const short = { limit: DASHBOARD_LIST_LENGTH };

	const [recent, due, withFace, ahead, organizations, cards, tags, byKind, drafts, unread, self] =
		await Promise.all([
			listPeopleByFilter(ctx, emptyFilter(), { ...short, sort: "recent" }),
			listPeopleByFilter(
				ctx,
				{ ...emptyFilter(), followup: "due" },
				{ ...short, sort: "followup" },
			),
			// Counted only, so the cheapest order will do.
			findPeopleIds(ctx, { ...emptyFilter(), face: "with" }, "recent"),
			db
				.selectFrom("person")
				.select("id")
				.where("status", "=", "active")
				.where("is_self", "=", 0)
				.where("next_followup_date", ">", today)
				.where("next_followup_date", "<=", addDays(today, DASHBOARD_UPCOMING_DAYS))
				.orderBy("next_followup_date")
				.orderBy("id")
				.execute(),
			db
				.selectFrom("organization")
				.select((eb) => eb.fn.countAll<number>().as("count"))
				.where("status", "=", "active")
				.executeTakeFirstOrThrow(),
			db
				.selectFrom("card")
				.select(["status", (eb) => eb.fn.countAll<number>().as("count")])
				.groupBy("status")
				.execute(),
			db
				.selectFrom("tag")
				.select((eb) => eb.fn.countAll<number>().as("count"))
				.executeTakeFirstOrThrow(),
			// The pairs and the counts come from the dashboard's own snapshot.
			pairUpdatesForCounts(db, ctx.now).then((updates) => countOpenReviewItems(db, updates)),
			listCards(db, cardsQuerySchema.parse({ status: "draft", ...short })),
			countUnreadCards(db),
			findSelfId(db),
		]);

	const upcoming = await loadPersonSummaries(
		db,
		ahead.slice(0, DASHBOARD_LIST_LENGTH).map((row) => row.id),
	);
	const notes = new Map(
		(
			await inChunks(
				[...due.items, ...upcoming].map((person) => person.id),
				(part) =>
					db
						.selectFrom("person")
						.select(["id", "next_followup_note"])
						.where("id", "in", part)
						.execute(),
			)
		).map((row) => [row.id, row.next_followup_note]),
	);
	const withNote = (person: Followup["person"]): Followup => ({
		person,
		note: notes.get(person.id) ?? "",
	});
	const [own] = self === null ? [] : await loadPersonSummaries(db, [self]);
	const cardCount = (wanted: (status: string) => boolean): number =>
		cards.reduce((sum, row) => sum + (wanted(row.status) ? Number(row.count) : 0), 0);

	return {
		today,
		counts: {
			people: recent.total,
			peopleWithFace: withFace.length,
			organizations: Number(organizations.count),
			cards: cardCount((status) => status !== "archived"),
			tags: Number(tags.count),
		},
		review: { total: Object.values(byKind).reduce((sum, count) => sum + count, 0), byKind },
		followups: {
			due: due.items.map(withNote),
			dueCount: due.total,
			upcoming: upcoming.map(withNote),
			upcomingCount: ahead.length,
		},
		recentPeople: recent.items,
		drafts: {
			items: drafts.items,
			count: cardCount((status) => status === "draft"),
			unread,
		},
		self: own ?? null,
		aiConfigured: (await getAiSettingsView(ctx)).provider !== null,
		faceState: ctx.faceModels.status().state,
	};
}

type StorageContext = Pick<AppContext, "db" | "dialect" | "config" | "blobs" | "databaseLocation">;

const sizeOf = async (file: string): Promise<number> => {
	try {
		return (await stat(file)).size;
	} catch {
		return 0;
	}
};

/**
 * Bytes the database takes. On SQLite the file and what is still in its write-ahead log; on
 * Postgres what the server reports for the whole database, which is what a hosting plan counts.
 */
async function databaseBytes(ctx: StorageContext): Promise<number | null> {
	if (ctx.dialect === "sqlite") {
		const file = ctx.databaseLocation;
		return (await sizeOf(file)) + (await sizeOf(`${file}-wal`));
	}
	try {
		const result = await sql<{
			bytes: string | number;
		}>`select pg_database_size(current_database()) as bytes`.execute(ctx.db);
		const bytes = Number(result.rows[0]?.bytes);
		return Number.isSafeInteger(bytes) ? bytes : null;
	} catch {
		// A role that may not ask is no reason to fail the whole page.
		return null;
	}
}

/** Free space where the data folder is. Null when the data is kept elsewhere. */
async function freeBytes(ctx: StorageContext): Promise<number | null> {
	if (ctx.config.backend !== "local") return null;
	try {
		const disk = await statfs(ctx.config.dataDir);
		const bytes = disk.bavail * disk.bsize;
		return Number.isSafeInteger(bytes) ? bytes : null;
	} catch {
		return null;
	}
}

export async function getStorageInfo(ctx: StorageContext): Promise<StorageInfo> {
	const files = await ctx.db
		.selectFrom("blob")
		.select((eb) => [
			eb.fn.countAll<number>().as("count"),
			eb.fn.sum<number | null>("size").as("bytes"),
		])
		.executeTakeFirstOrThrow();
	return {
		backend: ctx.config.backend,
		database: { location: ctx.databaseLocation, bytes: await databaseBytes(ctx) },
		files: {
			location: ctx.blobs.location,
			count: Number(files.count),
			bytes: Number(files.bytes ?? 0),
		},
		freeBytes: await freeBytes(ctx),
		maxUploadBytes: ctx.config.maxUploadBytes,
	};
}
