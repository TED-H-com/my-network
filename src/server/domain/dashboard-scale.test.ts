import { afterEach, beforeEach, expect, it } from "vitest";
import { embedding, insertFace } from "../../../test/helpers/faces.ts";
import { person } from "../../../test/helpers/people.ts";
import { createTestRuntime, type TestRuntime } from "../../../test/helpers/runtime.ts";
import { measureReads } from "../../../test/helpers/staging.ts";
import { DASHBOARD_UPCOMING_DAYS } from "../../shared/api.ts";
import { addDays, newId } from "../../shared/ids.ts";
import type { AppContext } from "../context.ts";
import { chunk } from "../db/util.ts";
import { getDashboard } from "./dashboard.ts";
import {
	emptyFilter,
	findPeopleIds,
	findSelfId,
	listPeopleByFilter,
	savePerson,
} from "./people.ts";
import { loadPersonSummaries } from "./people-read.ts";
import { writeSetting } from "./settings.ts";

let runtime: TestRuntime;
let ctx: AppContext;
const today = "2026-12-26";
beforeEach(async () => {
	runtime = await createTestRuntime(
		{ MYNETWORK_TIME_ZONE: "Asia/Taipei" },
		{ now: () => new Date(`${today}T02:00:00Z`) },
	);
	ctx = runtime.ctx;
});
afterEach(() => runtime.dispose());

// Retain the former full-list calculation for every person field on the overview.
async function reference() {
	const { db } = ctx;
	const recent = await listPeopleByFilter(ctx, emptyFilter(), { sort: "recent", limit: 6 });
	const due = await listPeopleByFilter(
		ctx,
		{ ...emptyFilter(), followup: "due" },
		{ sort: "followup", limit: 6 },
	);
	const faces = await findPeopleIds(ctx, { ...emptyFilter(), face: "with" }, "recent");
	const ahead = await db
		.selectFrom("person")
		.select("id")
		.where("status", "=", "active")
		.where("is_self", "=", 0)
		.where("next_followup_date", ">", today)
		.where("next_followup_date", "<=", addDays(today, DASHBOARD_UPCOMING_DAYS))
		.orderBy("next_followup_date")
		.orderBy("id")
		.execute();
	const upcoming = await loadPersonSummaries(
		db,
		ahead.slice(0, 6).map((row) => row.id),
	);
	const notes = new Map(
		(await db.selectFrom("person").select(["id", "next_followup_note"]).execute()).map((row) => [
			row.id,
			row.next_followup_note,
		]),
	);
	const withNote = (person: (typeof upcoming)[number]) => ({
		person,
		note: notes.get(person.id) ?? "",
	});
	const self = await findSelfId(db);
	return {
		people: recent.total,
		peopleWithFace: faces.length,
		recentPeople: recent.items,
		self: self ? (await loadPersonSummaries(db, [self]))[0] : null,
		followups: {
			due: due.items.map(withNote),
			dueCount: due.total,
			upcoming: upcoming.map(withNote),
			upcomingCount: ahead.length,
		},
	};
}

async function compare() {
	const sizes: number[] = [];
	const db = ctx.db.withPlugin(
		measureReads("person", (size, first) => {
			// One note per displayed follow-up, across both panels.
			if (first && "next_followup_note" in first && !("name_local" in first))
				expect(size).toBeLessThanOrEqual(12);
			else sizes.push(size);
		}),
	);
	const { counts, recentPeople, self, followups } = await getDashboard({ ...ctx, db });
	expect({
		people: counts.people,
		peopleWithFace: counts.peopleWithFace,
		recentPeople,
		self,
		followups,
	}).toEqual(await reference());
	return sizes;
}

async function seed(count: number) {
	const first = await savePerson(
		ctx,
		null,
		{ edit: person({ latin: "Quill 999" }), baseUpdatedAt: null },
		"owner",
	);
	const template = await ctx.db
		.selectFrom("person")
		.selectAll()
		.where("id", "=", first.id)
		.executeTakeFirstOrThrow();
	const rows = Array.from({ length: count }, (_, i) => ({
		...template,
		id: newId(),
		name_latin: i % 4 === 0 ? "" : `Quill ${count - i}`,
		name_local: i % 4 === 1 ? "" : `星雲${i % 9}`,
		next_followup_date: today,
		next_followup_note: `Note ${i}`,
	}));
	for (const part of chunk(rows, 30)) await ctx.db.insertInto("person").values(part).execute();
	return rows;
}

it("matches the empty full lists", async () => {
	await compare();
});

it("limits person reads to six outside date ties, including faces and upcoming IDs", async () => {
	const rows = await seed(32);
	for (const [i, row] of rows.entries()) {
		await ctx.db
			.updateTable("person")
			.set({
				updated_at: new Date(Date.UTC(2026, 11, 25, 0, i)).toISOString(),
				next_followup_date: i < 16 ? addDays(today, -i) : addDays(today, 1 + (i % 14)),
			})
			.where("id", "=", row.id)
			.execute();
		if (i < 9) await insertFace(ctx, embedding({ 0: 1 }), { personId: row.id });
	}
	const sizes = await compare();
	expect(Math.max(...sizes)).toBeLessThanOrEqual(6);
});

it("matches both filing scripts across pages of equal dates, equal names, self and archived contacts", async () => {
	const rows = await seed(420);
	const [self, archived] = rows;
	expect.assert(self && archived);
	await ctx.db.updateTable("person").set({ is_self: 1 }).where("id", "=", self.id).execute();
	await ctx.db
		.updateTable("person")
		.set({ status: "archived" })
		.where("id", "=", archived.id)
		.execute();
	for (const row of [self, archived, ...rows.slice(-2)])
		await insertFace(ctx, embedding({ 0: 1 }), { personId: row.id });
	for (const language of ["zh-TW", "en"] as const) {
		await writeSetting(ctx.db, ctx.now().toISOString(), "preferences", {
			language,
			showLocalNumbers: true,
			defaultRegion: "TW",
		});
		const sizes = await compare();
		expect(Math.max(...sizes)).toBeLessThanOrEqual(200);
		expect(sizes.length).toBeLessThan(30);
	}
});

it("keeps earlier date groups when only the sixth place cuts through a tie", async () => {
	const rows = await seed(55);
	await ctx.db
		.updateTable("person")
		.set({
			updated_at: "2026-12-27T01:00:00.000Z",
			next_followup_date: addDays(today, -1),
			name_local: "星雲999",
		})
		.where(
			"id",
			"in",
			rows.slice(10, 13).map((row) => row.id),
		)
		.execute();
	await compare();
});

it("breaks identical names by ID exactly at and one beyond a full page of ties", async () => {
	await seed(205);
	await ctx.db
		.updateTable("person")
		.set({ name_local: "星雲測試", name_latin: "Quill Test", next_followup_date: today })
		.execute();
	const sizes = await compare();
	expect(Math.max(...sizes)).toBe(200);
	const copy = await ctx.db.selectFrom("person").selectAll().limit(1).executeTakeFirstOrThrow();
	await ctx.db
		.insertInto("person")
		.values({ ...copy, id: newId(), name_local: "一", name_latin: "A" })
		.execute();
	expect(Math.max(...(await compare()))).toBe(200);
});
