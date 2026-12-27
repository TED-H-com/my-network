import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { draft, draftIdentity, relationship } from "../../../test/helpers/drafts.ts";
import { embedding, insertFace, ScriptedFaceEngine } from "../../../test/helpers/faces.ts";
import { renderTestCard } from "../../../test/helpers/images.ts";
import { identity, person, wangDaming } from "../../../test/helpers/people.ts";
import { createTestRuntime, type TestRuntime } from "../../../test/helpers/runtime.ts";
import {
	DASHBOARD_UPCOMING_DAYS,
	dashboardSchema,
	peopleQuerySchema,
	storageInfoSchema,
} from "../../shared/api.ts";
import type { PersonEdit } from "../../shared/edit.ts";
import { addDays } from "../../shared/ids.ts";
import { REVIEW_KINDS } from "../../shared/vocab.ts";
import type { AppContext } from "../context.ts";
import { createCard } from "./cards.ts";
import { confirmCard } from "./confirm.ts";
import { DASHBOARD_LIST_LENGTH, getDashboard, getStorageInfo } from "./dashboard.ts";
import { archiveCard, archivePerson } from "./lifecycle.ts";
import { mergeOrganizations, mergePeople } from "./merge.ts";
import { getPerson, listPeople, savePerson } from "./people.ts";
import { askReviewItem, closeReviewItems } from "./review.ts";
import { saveAiSettings } from "./settings.ts";
import { createTag } from "./tags.ts";

describe("the dashboard", () => {
	let runtime: TestRuntime | undefined;
	let ctx: AppContext;
	/** Ten in the morning in Taipei, the day after Christmas. */
	let clock = new Date("2026-12-26T02:00:00Z");

	async function open(
		env: Record<string, string> = {},
		overrides: Parameters<typeof createTestRuntime>[1] = {},
	) {
		clock = new Date("2026-12-26T02:00:00Z");
		runtime = await createTestRuntime(
			{ MYNETWORK_TIME_ZONE: "Asia/Taipei", ...env },
			{ now: () => clock, ...overrides },
		);
		ctx = runtime.ctx;
	}

	afterEach(async () => {
		await runtime?.dispose();
		runtime = undefined;
	});

	/** Each save a minute after the one before, so "last changed" has an order. */
	const add = async (edit: PersonEdit) => {
		clock = new Date(clock.getTime() + 60_000);
		return (await savePerson(ctx, null, { edit, baseUpdatedAt: null }, "owner")).id;
	};
	const named = (local: string, extra: Partial<PersonEdit> = {}) => person({ local }, extra);
	const capture = async () => (await createCard(ctx, { front: await renderTestCard() })).id;
	const dashboard = async () => dashboardSchema.parse(await getDashboard(ctx));
	const names = (people: Array<{ name: { local: string } }>) =>
		people.map((entry) => entry.name.local);

	it("says of a new installation that there is nothing yet", async () => {
		await open();
		expect(await dashboard()).toEqual({
			today: "2026-12-26",
			counts: { people: 0, peopleWithFace: 0, organizations: 0, cards: 0, tags: 0 },
			review: {
				total: 0,
				byKind: Object.fromEntries(REVIEW_KINDS.map((kind) => [kind, 0])),
			},
			followups: { due: [], dueCount: 0, upcoming: [], upcomingCount: 0 },
			recentPeople: [],
			drafts: { items: [], count: 0, unread: { skipped: 0, failed: 0 } },
			self: null,
			aiConfigured: false,
			faceState: "missing",
		});
	});

	it("takes today from where the installation is, not from the server's clock", async () => {
		await open();
		// Five in the afternoon in London is already tomorrow in Taipei.
		clock = new Date("2026-12-26T17:00:00Z");
		expect((await dashboard()).today).toBe("2026-12-27");
		await runtime?.dispose();
		await open({ MYNETWORK_TIME_ZONE: "America/Los_Angeles" });
		expect((await dashboard()).today).toBe("2026-12-25");
	});

	it("counts contacts as the contact list does", async () => {
		await open();
		const wang = await add(wangDaming());
		const lin = await add(
			named("林小美", { identities: [identity({ local: "範例銀行" }, [{ local: "經理" }])] }),
		);
		const chang = await add(named("張無照片"));
		const archived = await add(named("陳已封存"));
		const twin = await add(named("王大明"));
		const self = await add(
			named("我自己", {
				isSelf: true,
				identities: [identity({ local: "我的公司" }, [{ local: "負責人" }])],
			}),
		);
		await archivePerson(ctx, archived, "owner");
		await mergePeople(ctx, wang, twin, "owner");
		// Faces: one contact twice, an archived person, the owner, and one nobody has claimed.
		await insertFace(ctx, embedding({ 0: 1 }), { personId: wang });
		await insertFace(ctx, embedding({ 0: 1 }), { personId: wang });
		await insertFace(ctx, embedding({ 1: 1 }), { personId: archived });
		await insertFace(ctx, embedding({ 2: 1 }), { personId: self });
		await insertFace(ctx, embedding({ 3: 1 }));
		await createTag(ctx, { name: "金融", category: "industry" }, "owner");

		const shown = await dashboard();
		// 範例科技, 台灣範例產業協會, 範例銀行 and the owner's own company.
		expect(shown.counts).toEqual({
			people: 3,
			peopleWithFace: 1,
			organizations: 4,
			cards: 0,
			// 客戶 and 半導體 came with 王大明.
			tags: 3,
		});
		// Neither the archived one, nor the record that was merged away, nor the owner.
		expect(shown.recentPeople.map((entry) => entry.id).sort()).toEqual([wang, lin, chang].sort());
		expect(shown.self).toMatchObject({
			id: self,
			isSelf: true,
			name: { local: "我自己" },
			headline: { organization: { local: "我的公司" }, title: { local: "負責人" } },
		});

		const list = async (query: object) =>
			(await listPeople(ctx, peopleQuerySchema.parse(query))).total;
		expect(shown.counts.people).toBe(await list({}));
		expect(shown.counts.peopleWithFace).toBe(await list({ face: "with" }));

		// A profile the owner put away is not offered as theirs.
		await archivePerson(ctx, self, "owner");
		expect((await dashboard()).self).toBeNull();
	});

	it("does not count an organisation that was merged into another", async () => {
		await open();
		await add(named("甲", { identities: [identity({ local: "範例科技" }, [])] }));
		await add(named("乙", { identities: [identity({ local: "範例科技集團" }, [])] }));
		const organizations = await ctx.db
			.selectFrom("organization")
			.select("id")
			.orderBy("id")
			.execute();
		const [kept, merged] = organizations.map((row) => row.id);
		if (kept === undefined || merged === undefined) throw new Error("two organisations expected");
		expect((await dashboard()).counts.organizations).toBe(2);
		await mergeOrganizations(ctx, kept, merged, "owner");
		expect((await dashboard()).counts.organizations).toBe(1);
	});

	it("lists the people changed last, the newest first, a handful of them", async () => {
		await open();
		const ids: string[] = [];
		for (let index = 1; index <= DASHBOARD_LIST_LENGTH + 2; index += 1) {
			ids.push(await add(named(`聯絡人${index}`)));
		}
		expect(DASHBOARD_LIST_LENGTH).toBe(6);
		expect(names((await dashboard()).recentPeople)).toEqual([
			"聯絡人8",
			"聯絡人7",
			"聯絡人6",
			"聯絡人5",
			"聯絡人4",
			"聯絡人3",
		]);

		// A change brings a person back to the top.
		const first = ids[0] ?? "";
		const stored = await getPerson(ctx.db, first);
		clock = new Date(clock.getTime() + 60_000);
		await savePerson(
			ctx,
			first,
			{ edit: named("聯絡人1", { note: "剛聊過" }), baseUpdatedAt: stored.updatedAt },
			"owner",
		);
		const shown = await dashboard();
		expect(names(shown.recentPeople).slice(0, 2)).toEqual(["聯絡人1", "聯絡人8"]);
		expect(shown.counts.people).toBe(8);
	});

	it("says who is due to be contacted and who soon will be", async () => {
		await open();
		const followup = (local: string, date: string, note = "") =>
			add(named(local, { nextFollowupDate: date, nextFollowupNote: note }));
		// Stored in another order than the dates run.
		await followup("兩週後", "2027-01-09", "新年拜訪");
		await followup("今天", "2026-12-26", "回電");
		await followup("明天", "2026-12-27", "寄報價單");
		await followup("上個月", "2026-11-20", "約吃飯");
		await followup("昨天", "2026-12-25");
		await followup("兩週又一天", "2027-01-10");
		await add(named("沒有約"));
		// Neither someone put away nor the owner is on either list: overdue, or with tomorrow's date.
		for (const [local, date] of [
			["已封存的舊約", "2026-12-01"],
			["已封存的新約", "2026-12-27"],
		] as const) {
			await archivePerson(ctx, await followup(local, date), "owner");
		}
		await add(named("我自己", { isSelf: true, nextFollowupDate: "2026-12-27" }));
		expect(DASHBOARD_UPCOMING_DAYS).toBe(14);

		const { followups } = await dashboard();
		expect(
			followups.due.map((entry) => [
				entry.person.name.local,
				entry.person.nextFollowupDate,
				entry.note,
			]),
		).toEqual([
			["上個月", "2026-11-20", "約吃飯"],
			["昨天", "2026-12-25", ""],
			["今天", "2026-12-26", "回電"],
		]);
		expect(followups.dueCount).toBe(3);
		expect(
			followups.upcoming.map((entry) => [
				entry.person.name.local,
				entry.person.nextFollowupDate,
				entry.note,
			]),
		).toEqual([
			["明天", "2026-12-27", "寄報價單"],
			["兩週後", "2027-01-09", "新年拜訪"],
		]);
		expect(followups.upcomingCount).toBe(2);
		// The number leads to the contact list filtered the same way.
		expect(followups.dueCount).toBe(
			(await listPeople(ctx, peopleQuerySchema.parse({ followup: "due" }))).total,
		);

		// A day later, tomorrow's is due and the one two weeks and a day off comes into view.
		clock = new Date(clock.getTime() + 24 * 3_600_000);
		const next = (await dashboard()).followups;
		expect(names(next.due.map((entry) => entry.person))).toEqual([
			"上個月",
			"昨天",
			"今天",
			"明天",
		]);
		expect(names(next.upcoming.map((entry) => entry.person))).toEqual(["兩週後", "兩週又一天"]);
		expect([next.dueCount, next.upcomingCount]).toEqual([4, 2]);
	});

	it("shows a handful of each and counts them all", async () => {
		await open();
		for (let day = 1; day <= 8; day += 1) {
			await add(named(`逾期${day}`, { nextFollowupDate: addDays("2026-11-30", day) }));
			await add(named(`將到${day}`, { nextFollowupDate: addDays("2026-12-26", day) }));
		}
		const { followups } = await dashboard();
		expect(names(followups.due.map((entry) => entry.person))).toEqual([
			"逾期1",
			"逾期2",
			"逾期3",
			"逾期4",
			"逾期5",
			"逾期6",
		]);
		expect(followups.dueCount).toBe(8);
		expect(names(followups.upcoming.map((entry) => entry.person))).toEqual([
			"將到1",
			"將到2",
			"將到3",
			"將到4",
			"將到5",
			"將到6",
		]);
		expect(followups.upcomingCount).toBe(8);
	});

	it("counts cards, and shows the newest that still wait to be confirmed", async () => {
		await open();
		const cards: string[] = [];
		for (let index = 0; index < DASHBOARD_LIST_LENGTH + 3; index += 1) cards.push(await capture());
		// The two newest are no longer waiting: one was confirmed, one put away.
		const [failed] = cards;
		const [archived, confirmed] = cards.slice(-2);
		if (confirmed === undefined || archived === undefined || failed === undefined) {
			throw new Error("cards expected");
		}
		await confirmCard(
			ctx,
			confirmed,
			{
				draft: draft({ local: "王大明" }, [draftIdentity({ local: "範例科技" }, [])]),
				personId: null,
				baseUpdatedAt: null,
				isSelf: false,
				relationship: relationship(),
				faceIds: [],
			},
			"owner",
		);
		await archiveCard(ctx, archived, "owner");
		// As the background work leaves cards when no provider is chosen, or the provider fails.
		await ctx.db
			.updateTable("card")
			.set({ process_status: "ready", extraction_status: "skipped" })
			.where("status", "=", "draft")
			.execute();
		await ctx.db
			.updateTable("card")
			.set({ extraction_status: "failed" })
			.where("id", "=", failed)
			.execute();

		const shown = await dashboard();
		expect(shown.counts.cards).toBe(8);
		expect(shown.drafts.count).toBe(7);
		expect(shown.drafts.items.map((card) => card.id)).toEqual(cards.slice(1, 7).reverse());
		expect(shown.drafts.items.every((card) => card.status === "draft")).toBe(true);
		expect(shown.drafts.unread).toEqual({ skipped: 6, failed: 1 });
		expect(shown.counts.people).toBe(1);
	});

	it("counts the questions that are open, by kind", async () => {
		await open();
		const id = await add(wangDaming());
		const at = clock.toISOString();
		const ask = (subjectKey: string) =>
			askReviewItem(ctx.db, at, {
				kind: "tag_suggestion",
				subjectKey,
				personId: id,
				payload: { tags: [{ name: "台北", category: "region" }] },
			});
		await ask("one");
		await ask("two");
		await ask("three");
		await closeReviewItems(ctx.db, at, { subjectKey: "three" }, "dismissed", {});

		const { review } = await dashboard();
		expect(review.total).toBe(2);
		expect(review.byKind).toMatchObject({ tag_suggestion: 2, duplicate_person: 0, face_match: 0 });
	});

	it("knows whether an AI provider is chosen and whether faces can be told apart", async () => {
		await open({}, { faces: new ScriptedFaceEngine() });
		expect(await dashboard()).toMatchObject({ aiConfigured: false, faceState: "ready" });
		await saveAiSettings(ctx, {
			provider: "gemini",
			model: "gemini-helium",
			baseUrl: null,
			apiKey: "not-a-real-key",
		});
		expect((await dashboard()).aiConfigured).toBe(true);

		await runtime?.dispose();
		await open({ MYNETWORK_AI_PROVIDER: "anthropic", MYNETWORK_AI_API_KEY: "not-a-real-key" });
		expect(await dashboard()).toMatchObject({ aiConfigured: true, faceState: "missing" });
	});
});

describe("where the data is kept", () => {
	let runtime: TestRuntime | undefined;

	afterEach(async () => {
		await runtime?.dispose();
		runtime = undefined;
	});

	async function filesUnder(dir: string): Promise<number[]> {
		const sizes: number[] = [];
		for (const entry of await readdir(dir, { withFileTypes: true, recursive: true })) {
			if (entry.isFile()) sizes.push((await stat(join(entry.parentPath, entry.name))).size);
		}
		return sizes;
	}

	it("names the places and measures what is in them", async () => {
		runtime = await createTestRuntime({ MYNETWORK_MAX_UPLOAD_MB: "7" });
		const { ctx, dataDir } = runtime;
		// The suite also runs on Postgres (MYNETWORK_TEST_PG_URL), with the pictures still on disk.
		const onSqlite = ctx.dialect === "sqlite";
		if (!onSqlite) {
			// Its address, without the user name and password the connection string holds.
			expect(ctx.databaseLocation).toMatch(/^postgres(ql)?:\/\/[^@]*$/);
		}

		const empty = storageInfoSchema.parse(await getStorageInfo(ctx));
		expect(empty).toMatchObject({
			backend: "local",
			database: { location: onSqlite ? join(dataDir, "my-network.db") : ctx.databaseLocation },
			files: { location: join(dataDir, "blobs"), count: 0, bytes: 0 },
			maxUploadBytes: 7 * 1024 * 1024,
		});
		expect(empty.database.bytes).toBeGreaterThan(0);
		expect(empty.freeBytes).toBeGreaterThan(0);

		await createCard(ctx, { front: await renderTestCard() });
		await createCard(ctx, { front: await renderTestCard({ lines: ["另一張名片"] }) });
		const filled = storageInfoSchema.parse(await getStorageInfo(ctx));
		const onDisk = await filesUnder(join(dataDir, "blobs"));
		expect(onDisk.length).toBeGreaterThanOrEqual(2);
		expect(filled.files.count).toBe(onDisk.length);
		expect(filled.files.bytes).toBe(onDisk.reduce((sum, size) => sum + size, 0));

		if (onSqlite) {
			// The database is its file and what has not been written back into it yet.
			const file = (await stat(join(dataDir, "my-network.db"))).size;
			const log = await stat(join(dataDir, "my-network.db-wal")).then(
				(found) => found.size,
				() => 0,
			);
			expect(filled.database.bytes).toBe(file + log);
			expect(log).toBeGreaterThan(0);
		} else {
			// What the server reports for the whole database; other tests write to it meanwhile.
			expect(Number.isSafeInteger(filled.database.bytes)).toBe(true);
			expect(filled.database.bytes).toBeGreaterThan(0);
		}
	});
});
