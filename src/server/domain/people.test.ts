import { ColumnNode, ReferenceNode, SelectQueryNode } from "kysely";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { relationship, wangFirstCard } from "../../../test/helpers/drafts.ts";
import { renderTestCard } from "../../../test/helpers/images.ts";
import { contact, identity, person, wangDaming } from "../../../test/helpers/people.ts";
import { createTestRuntime, duringRead, type TestRuntime } from "../../../test/helpers/runtime.ts";
import { AnyOrder, Hold, readsTable } from "../../../test/helpers/staging.ts";
import { type PeopleQuery, peopleQueryParams, peopleQuerySchema } from "../../shared/api.ts";
import type { PersonEdit } from "../../shared/edit.ts";
import { AppError } from "../../shared/errors.ts";
import { draftFromExtraction, emptyExtraction } from "../../shared/extraction.ts";
import type { AppContext } from "../context.ts";
import { toCsv } from "../export/csv.ts";
import { toVCards } from "../export/vcard.ts";
import { finishExtraction } from "../extract/validate.ts";
import { createCard } from "./cards.ts";
import { confirmCard } from "./confirm.ts";
import { archivePerson, deletePerson } from "./lifecycle.ts";
import { mergePeople } from "./merge.ts";
import {
	emptyFilter,
	filterFromQuery,
	findPeopleIds,
	getPerson,
	getSelf,
	listPeople,
	markContacted,
	savePerson,
	searchGroups,
	searchTerms,
	sortMatches,
} from "./people.ts";
import { loadPersonDetails, refreshPersonSearch, snapshotPersonEdit } from "./people-read.ts";
import { listTags } from "./tags.ts";

describe("the contact list and keyword search", () => {
	let runtime: TestRuntime;
	let ctx: AppContext;
	let clock: number;

	beforeEach(async () => {
		clock = Date.parse("2026-12-26T09:00:00.000Z");
		runtime = await createTestRuntime(
			{ MYNETWORK_TIME_ZONE: "Asia/Taipei" },
			{ now: () => new Date(clock) },
		);
		ctx = runtime.ctx;
	});
	afterEach(async () => {
		await runtime.dispose();
	});

	const add = async (edit: PersonEdit) => {
		clock += 60_000;
		return (await savePerson(ctx, null, { edit, baseUpdatedAt: null }, "owner")).id;
	};
	const names = async (query: Partial<Record<keyof PeopleQuery, unknown>> = {}) =>
		(await listPeople(ctx, peopleQuerySchema.parse(query))).items.map(
			(item) => item.name.local || item.name.latin,
		);

	it.each([
		["臺", "台"],
		["台", "臺"],
	])(
		"finds %s through %s and preserves the stored and exported spelling",
		async (stored, typed) => {
			const name = `${stored}測星`;
			const org = `${stored}灣紙鳶測試社`;
			const address = `${stored}灣測試路`;
			const id = await add(
				person(
					{ local: name },
					{
						identities: [identity({ local: org }, [], { contacts: [contact("address", address)] })],
					},
				),
			);
			expect(await names({ q: typed })).toEqual([name]);
			const detail = await getPerson(ctx.db, id);
			expect(detail).toMatchObject({
				name: { local: name },
				identities: [{ organization: { name: { local: org } }, contacts: [{ value: address }] }],
			});
			for (const text of [
				toCsv([detail]),
				toVCards([detail], {
					version: "3.0",
					layout: "person",
					prefer: "local",
					productId: "-//My Network//1//EN",
				}),
			]) {
				for (const original of [name, org, address]) expect(text).toContain(original);
				expect(text).not.toContain(typed);
			}
		},
	);

	it("finds the saved role number and the original number on its linked draft independently", async () => {
		const personId = await add(
			person(
				{ latin: "Kite Tester" },
				{
					identities: [
						identity({ latin: "Paper Kite" }, [], {
							contacts: [contact("other", "10458575", { label: "統一編號" })],
						}),
					],
				},
			),
		);
		const card = await createCard(ctx, { front: await renderTestCard() });
		const draft = draftFromExtraction(
			finishExtraction({
				...emptyExtraction(),
				identities: [wangFirstCard().identities[0]],
				otherText: ["統編04595257", "Clouds"],
			}),
		);
		expect(draft.otherText).toEqual(["Clouds"]);
		await ctx.db
			.updateTable("card")
			.set({ person_id: personId, status: "confirmed", draft_json: JSON.stringify(draft) })
			.where("id", "=", card.id)
			.execute();
		await refreshPersonSearch(ctx.db, personId);
		for (const q of ["10458575", "04595257", "Clouds"])
			expect(await names({ q })).toEqual(["Kite Tester"]);
	});

	it("refuses a person whose name and contact detail are blank after cleaning", async () => {
		await expect(
			add(person({ latin: "  " }, { contacts: [contact("email", "  ")] })),
		).rejects.toThrow(/A person needs/);
		expect(await names()).toEqual([]);
	});

	it("sorts dates in opposite directions, breaking ties by name and leaving missing dates last", async () => {
		const rows = [
			["Zen", null],
			["Bee", "2026-01-01"],
			["Ada", "2026-01-01"],
			["Dee", "2026-03-01"],
			["Kit", null],
		] as const;
		for (const [latin, date] of rows)
			await add(person({ latin }, { lastContactedDate: date, nextFollowupDate: date }));
		expect(await names({ sort: "last_contacted" })).toEqual(["Dee", "Ada", "Bee", "Kit", "Zen"]);
		expect(await names({ sort: "followup" })).toEqual(["Ada", "Bee", "Dee", "Kit", "Zen"]);
	});

	it("orders simultaneous changes by name and id even when a page arrives out of order", () => {
		const row = (id: string, name_latin: string, day: number) => ({
			id,
			name_latin,
			name_local: "",
			created_at: new Date(2026, 1, day).toISOString(),
			updated_at: new Date(2026, 1, day).toISOString(),
			last_contacted_date: null,
			next_followup_date: null,
		});
		const rows = [row("c", "Lee", 2), row("b", "Lee", 2), row("d", "Bo", 1), row("a", "Yu", 3)];
		expect(sortMatches(rows, "recent", "latin").map((p) => p.id)).toEqual(["a", "b", "c", "d"]);
	});

	it("ignores empty alternatives and shows a title without an organisation", async () => {
		const id = await add(
			person({ latin: "Yu Lin" }, { identities: [identity({}, [{ latin: "Writer" }])] }),
		);
		await add(wangDaming());
		expect(await findPeopleIds(ctx, { ...emptyFilter(), anyOf: [[], ["writer"]] })).toEqual([id]);
		expect((await listPeople(ctx, peopleQuerySchema.parse({ q: "writer" }))).items).toMatchObject([
			{ id, headline: { organization: { local: "", latin: "" }, title: { latin: "Writer" } } },
		]);
	});

	it("skips missing people during bulk reads and search refreshes", async () => {
		const id = await add(wangDaming());
		expect(await loadPersonDetails(ctx.db, [])).toEqual([]);
		expect(await snapshotPersonEdit(ctx.db, "gone")).toBeNull();
		await refreshPersonSearch(ctx.db, "gone");
		expect((await loadPersonDetails(ctx.db, ["gone", id])).map((p) => p.id)).toEqual([id]);
		expect(await names({ q: "David" })).toEqual(["王大明"]);
	});

	it.each(["save", "contacted"])(
		"keeps the full %s readback when deleted after resolving the saved ID",
		async (action) => {
			const edit = person(
				{ latin: "Ana" },
				{
					identities: [identity({ latin: "Studio" }, [{ latin: "Editor" }])],
					contacts: [contact("email", "ana@example.org")],
				},
			);
			const id = action === "contacted" ? await add(edit) : null;

			const result = await duringRead(
				runtime,
				// currentPersonId checks for a merge at the start of the post-commit read.
				new Hold(
					(node) =>
						readsTable("person")(node) &&
						SelectQueryNode.is(node) &&
						node.selections?.some(
							({ selection }) =>
								ReferenceNode.is(selection) &&
								ColumnNode.is(selection.column) &&
								selection.column.column.name === "merged_into",
						) === true,
				),
				(reader) =>
					id === null
						? savePerson(reader.ctx, null, { edit, baseUpdatedAt: null }, "owner")
						: markContacted(reader.ctx, id, null, "owner"),
				async () => {
					const row = await ctx.db.selectFrom("person").select("id").executeTakeFirstOrThrow();
					await deletePerson(ctx, row.id, { deleteCards: false }, "owner");
				},
			);
			expect(result).toMatchObject({
				identities: [{ titles: [{ title: { latin: "Editor" } }] }],
				contacts: [{ value: "ana@example.org" }],
			});
		},
	);

	it("reports not found if a person disappears after resolving their id", async () => {
		const id = await add(wangDaming());
		const hold = new Hold(readsTable("person"));
		const result = getPerson(ctx.db.withPlugin(hold), id);
		await hold.reached;
		try {
			await deletePerson(ctx, id, { deleteCards: true }, "owner");
		} finally {
			hold.release();
		}
		await expect(result).rejects.toMatchObject({ code: "not_found" });
	});

	it("keeps confirmed card metadata searchable with an obsolete draft and missing scans", async () => {
		const personId = await add(person({ latin: "Kai Yu" }));
		const image = await renderTestCard();
		const card = await createCard(ctx, { front: image, back: image });
		await ctx.db
			.updateTable("card")
			.set({
				person_id: personId,
				status: "confirmed",
				received_date: "2026-02-01",
				occasion: "Atrium",
				draft_json: '{"otherText":["obsolete"]}',
			})
			.where("id", "=", card.id)
			.execute();
		const db = ctx.db.withPlugin(new AnyOrder());
		for (let i = 0; i < 8; i++)
			expect((await getPerson(db, personId)).cards[0]?.images.map((i) => i.side)).toEqual([
				"front",
				"back",
			]);
		await ctx.db.deleteFrom("card_image").where("card_id", "=", card.id).execute();
		await refreshPersonSearch(ctx.db, personId);
		expect((await getPerson(ctx.db, personId)).cards).toMatchObject([{ id: card.id, images: [] }]);
		expect(await names({ receivedTo: "2026-01-31" })).toEqual([]);
		expect(await names({ receivedTo: "2026-02-01", q: "atrium" })).toEqual(["Kai Yu"]);
		expect(await names({ q: "obsolete" })).toEqual([]);
	});

	it("orders equally ranked roles by id in both the headline and detail", async () => {
		const id = await add(
			person(
				{ latin: "Jo Yu" },
				{ identities: ["A", "B", "C"].map((latin) => identity({ latin }, [])) },
			),
		);
		await ctx.db
			.updateTable("identity")
			.set({ is_primary: 0, sort_order: 0 })
			.where("person_id", "=", id)
			.execute();
		const db = ctx.db.withPlugin(new AnyOrder());
		for (let i = 0; i < 5; i++) {
			const roles = (await getPerson(db, id)).identities;
			expect(roles.map((r) => r.organization?.name.latin)).toEqual(["A", "B", "C"]);
			expect(
				(await listPeople({ ...ctx, db }, peopleQuerySchema.parse({}))).items[0]?.headline
					?.organization.latin,
			).toBe("A");
		}
	});

	it("finds a person by any word stored about them, however it is typed", async () => {
		await add(wangDaming());
		await add(
			person(
				{ local: "林小美", latin: "May Lin" },
				{
					identities: [identity({ local: "另一家貿易有限公司" }, [{ local: "業務經理" }])],
					contacts: [contact("email", "may@trade.example")],
					note: "喜歡登山",
				},
			),
		);

		expect(await names({ q: "王大明" })).toEqual(["王大明"]);
		expect(await names({ q: "david" })).toEqual(["王大明"]);
		expect(await names({ q: "ＤＡＶＩＤ　wang" })).toEqual(["王大明"]);
		expect(await names({ q: "範例科技" })).toEqual(["王大明"]);
		expect(await names({ q: "理事長" })).toEqual(["王大明"]);
		expect(await names({ q: "信義路五段" })).toEqual(["王大明"]);
		expect(await names({ q: "0912 345 678" })).toEqual(["王大明"]);
		expect(await names({ q: "02-2345-6789" })).toEqual(["王大明"]);
		expect(await names({ q: "半導體" })).toEqual(["王大明"]);
		expect(await names({ q: "登山" })).toEqual(["林小美"]);
		expect(await names({ q: "MAY@TRADE.EXAMPLE" })).toEqual(["林小美"]);
		// Every word must match: a word from each person finds nobody.
		expect(await names({ q: "王大明 登山" })).toEqual([]);
		// Punctuation alone is not a search word, so it filters nothing (and can never act as a
		// LIKE wildcard).
		expect(await names({ q: "%" })).toHaveLength(2);
		expect(await names({ q: "_ %" })).toHaveLength(2);
		expect(await names({ q: "100%" })).toEqual([]);
		expect(await names()).toHaveLength(2);
	});

	it("runs one matching statement with 100 word conditions at the query limit", async () => {
		const words = Array.from({ length: 100 }, (_, i) => String.fromCharCode(0xac00 + i));
		const q = `${words.join(" ")}星`;
		expect(q).toHaveLength(200);
		// Ordinary q counts Unicode code points. The Ask fallback has a UTF-16 boundary.
		expect(peopleQuerySchema.parse({ q: "𠮷".repeat(200) }).q).toBe("𠮷".repeat(200));
		expect(peopleQuerySchema.safeParse({ q: `${q}字` }).success).toBe(false);
		const query = peopleQuerySchema.parse({ q });
		const wanted = await add(person({ local: "甲" }, { note: q }));
		await add(person({ local: "乙" }, { note: q.slice(0, -1) }));
		const statements: string[] = [];
		const db = ctx.db.withPlugin({
			transformQuery({ node, queryId }) {
				if (readsTable("person")(node))
					statements.push(ctx.db.getExecutor().compileQuery(node, queryId).sql);
				return node;
			},
			async transformResult({ result }) {
				return result;
			},
		});
		expect(await findPeopleIds({ ...ctx, db }, filterFromQuery(query))).toEqual([wanted]);
		expect(statements).toHaveLength(1);
		expect(statements[0]?.match(/"search_text" like /gi)).toHaveLength(100);
	});

	it("splits what is typed into folded terms", () => {
		expect(searchTerms("  David   WANG  ")).toEqual(["david", "wang"]);
		expect(searchTerms("0912-345-678")).toEqual(["0912345678"]);
		expect(searchTerms("王大明　王大明")).toEqual(["王大明"]);
		expect(searchTerms(" - % _ ")).toEqual([]);
	});

	it("sorts Chinese names by stroke count, then Latin names alphabetically", async () => {
		for (const name of ["陳志明", "丁一", "王大明", "林小美"]) await add(person({ local: name }));
		await add(person({ latin: "Zoe Chen" }));
		await add(person({ latin: "adam Lee" }));
		// 丁 (2 strokes) < 王 (4) < 林 (8) < 陳 (10). People with only a Latin name are filed under
		// it, after the Chinese names, without regard to capital letters.
		expect(await names({ sort: "name" })).toEqual([
			"丁一",
			"王大明",
			"林小美",
			"陳志明",
			"adam Lee",
			"Zoe Chen",
		]);
		expect((await names({ sort: "recent" }))[0]).toBe("adam Lee");
	});

	it("pages through the list and reports the total", async () => {
		for (let index = 1; index <= 5; index++) await add(person({ latin: `Person ${index}` }));
		const first = await listPeople(ctx, peopleQuerySchema.parse({ limit: 2 }));
		expect(first.items.map((item) => item.name.latin)).toEqual(["Person 1", "Person 2"]);
		expect(first.total).toBe(5);
		const second = await listPeople(
			ctx,
			peopleQuerySchema.parse({ limit: 2, cursor: first.nextCursor }),
		);
		expect(second.items.map((item) => item.name.latin)).toEqual(["Person 3", "Person 4"]);
		const last = await listPeople(
			ctx,
			peopleQuerySchema.parse({ limit: 2, cursor: second.nextCursor }),
		);
		expect(last.items.map((item) => item.name.latin)).toEqual(["Person 5"]);
		expect(last.nextCursor).toBeNull();
	});

	it("filters by tags, organisation, follow-up, status and the owner's own profile", async () => {
		const wang = await add(wangDaming());
		await add(
			person(
				{ local: "林小美" },
				{
					tags: [{ name: "客戶", category: "relationship", source: "user" }],
					nextFollowupDate: "2026-12-26",
				},
			),
		);
		const chen = await add(person({ local: "陳志明" }, { nextFollowupDate: "2027-01-15" }));
		const me = await add(person({ local: "我自己" }, { isSelf: true }));

		const tags = await listTags(ctx.db);
		const customer = tags.find((tag) => tag.name === "客戶");
		const semiconductor = tags.find((tag) => tag.name === "半導體");
		expect(customer?.personCount).toBe(2);
		expect(await names({ tagIds: customer?.id })).toEqual(["王大明", "林小美"]);
		expect(await names({ tagIds: `${customer?.id},${semiconductor?.id}` })).toEqual(["王大明"]);

		const detail = await getPerson(ctx.db, wang);
		const company = detail.identities[0]?.organization?.id;
		expect(await names({ organizationId: company })).toEqual(["王大明"]);

		// "Today" is 26 December in Taipei.
		expect(await names({ followup: "due" })).toEqual(["林小美"]);
		expect(await names({ followup: "scheduled", sort: "followup" })).toEqual(["林小美", "陳志明"]);

		expect(await names({ self: "only" })).toEqual(["我自己"]);
		expect(await names({ self: "include" })).toHaveLength(4);
		expect((await getSelf(ctx.db))?.id).toBe(me);

		await archivePerson(ctx, chen, "owner");
		expect(await names()).toEqual(["王大明", "林小美"]);
		expect(await names({ status: "archived" })).toEqual(["陳志明"]);

		// Their own profile, once put away, is not offered as theirs.
		await archivePerson(ctx, me, "owner");
		expect(await getSelf(ctx.db)).toBeNull();
	});

	it("filters by when a card was received, and finds people by where they were met", async () => {
		const image = await renderTestCard();
		const card = await createCard(ctx, { front: image });
		const confirmed = await confirmCard(
			ctx,
			card.id,
			{
				draft: wangFirstCard(),
				personId: null,
				baseUpdatedAt: null,
				isSelf: false,
				relationship: relationship({ receivedDate: "2026-06-03", occasion: "Computex 2026 攤位" }),
				faceIds: [],
			},
			"owner",
		);
		await add(person({ local: "林小美" }));

		expect(await names({ receivedFrom: "2026-06-01", receivedTo: "2026-06-30" })).toEqual([
			"王大明",
		]);
		expect(await names({ receivedFrom: "2026-07-01" })).toEqual([]);
		expect(await names({ q: "computex" })).toEqual(["王大明"]);
		expect((await getPerson(ctx.db, confirmed.personId)).cards[0]?.occasion).toBe(
			"Computex 2026 攤位",
		);
	});

	it("finds what may be stored in either language: of each group of words, one must appear", async () => {
		await add(wangDaming());
		await add(
			person(
				{ latin: "May Lin" },
				{
					identities: [
						identity({ latin: "Formosa Semiconductor Inc." }, [{ latin: "Sales Manager" }]),
					],
					contacts: [contact("address", "", { valueLatin: "No. 1, Science Park Rd, Hsinchu" })],
				},
			),
		);
		await add(
			person(
				{ local: "陳志明" },
				{ identities: [identity({ local: "另一家貿易有限公司" }, [{ local: "業務經理" }])] },
			),
		);

		// One group: the Chinese word finds 王大明 (his tag), the English one finds May Lin.
		expect(await names({ any: "半導體|semiconductor" })).toEqual(["王大明", "May Lin"]);
		// Two groups: both must be found, each by any of its words.
		expect(await names({ any: "半導體|semiconductor,業務|sales" })).toEqual(["May Lin"]);
		expect(await names({ any: "業務|sales" })).toEqual(["陳志明", "May Lin"]);
		// Groups narrow what the plain words already select.
		expect(await names({ q: "hsinchu", any: "業務|sales" })).toEqual(["May Lin"]);
		expect(await names({ q: "台北", any: "業務|sales" })).toEqual([]);
		// Typed any way: width, case, spaces and punctuation do not matter, a phrase stays whole.
		expect(await names({ any: "ＳＡＬＥＳ　manager" })).toEqual(["May Lin"]);
		expect(await names({ any: "manager sales" })).toEqual([]);
		// A group with nothing to look for asks for nothing.
		expect(await names({ any: "%|_, ,|" })).toHaveLength(3);
		expect(searchGroups([["  Taipei ", "台北", "TAIPEI"], ["-", ""], []])).toEqual([
			["taipei", "台北"],
		]);
		// The same groups given as a list, as a program would.
		expect(
			await names({
				any: [
					["半導體", "semiconductor"],
					["業務", "sales"],
				],
			}),
		).toEqual(["May Lin"]);
	});

	it("filters by the kind of organisation a person has a role in", async () => {
		// 王大明 chairs a company and presides over an association.
		await add(wangDaming());
		await add(
			person(
				{ local: "林小美" },
				{
					identities: [
						identity({ local: "範例大學" }, [{ local: "教授" }], { organizationKind: "academic" }),
					],
				},
			),
		);
		await add(person({ local: "陳志明" }));

		expect(await names({ orgKinds: "association" })).toEqual(["王大明"]);
		expect(await names({ orgKinds: "academic" })).toEqual(["林小美"]);
		expect(await names({ orgKinds: "academic,association" })).toEqual(["王大明", "林小美"]);
		expect(await names({ orgKinds: "company" })).toEqual(["王大明"]);
		expect(await names({ orgKinds: "government" })).toEqual([]);
		expect(await names({ orgKinds: "" })).toHaveLength(3);
		expect(() => peopleQuerySchema.parse({ orgKinds: "club" })).toThrow();
	});

	it("filters by when the owner was last in touch", async () => {
		await add(person({ local: "王大明" }, { lastContactedDate: "2026-12-20" }));
		await add(person({ local: "林小美" }, { lastContactedDate: "2026-06-30" }));
		await add(person({ local: "陳志明" }));

		expect(await names({ contactedFrom: "2026-12-01" })).toEqual(["王大明"]);
		expect(await names({ contactedTo: "2026-06-30" })).toEqual(["林小美"]);
		expect(await names({ contactedFrom: "2026-06-30", contactedTo: "2026-12-20" })).toEqual([
			"王大明",
			"林小美",
		]);
		expect(await names({ contactedFrom: "2026-07-01", contactedTo: "2026-12-19" })).toEqual([]);
		// "Not since": before that day, or never. The day itself counts as being in touch.
		expect(await names({ notContactedSince: "2026-07-01" })).toEqual(["林小美", "陳志明"]);
		expect(await names({ notContactedSince: "2026-06-30" })).toEqual(["陳志明"]);
		expect(await names({ notContactedSince: "2026-12-21" })).toHaveLength(3);
		expect(() => peopleQuerySchema.parse({ notContactedSince: "last summer" })).toThrow();
	});

	it("writes a search as a query string that reads back as the same search", () => {
		const query = peopleQuerySchema.parse({
			q: "王 經理",
			any: [
				["台北", "Taipei"],
				["半導體", "semi,conductor|x"],
			],
			tagIds: ["t1", "t2"],
			organizationId: "o1",
			orgKinds: ["association", "guild"],
			status: "archived",
			self: "include",
			followup: "due",
			face: "with",
			receivedFrom: "2026-01-01",
			receivedTo: "2026-12-31",
			contactedFrom: "2026-02-01",
			contactedTo: "2026-02-28",
			notContactedSince: "2026-06-01",
			sort: "followup",
			limit: 20,
			cursor: "40",
		});
		const params = peopleQueryParams(query);
		expect(params.get("any")).toBe("台北|Taipei,半導體|semi conductor x");
		const back = peopleQuerySchema.parse(Object.fromEntries(params));
		expect(back).toEqual({
			...query,
			any: [
				["台北", "Taipei"],
				["半導體", "semi conductor x"],
			],
		});

		// Defaults are left out, so the plain list has the plain address.
		expect(peopleQueryParams(peopleQuerySchema.parse({})).toString()).toBe("");
		expect(peopleQueryParams({ q: "  王大明 " }).toString()).toBe(
			new URLSearchParams({ q: "王大明" }).toString(),
		);
		expect(peopleQueryParams({ any: [[], [" ", "|"]] }).toString()).toBe("");
	});

	it("answers with the surviving record when asked for one that was merged away", async () => {
		const kept = await add(
			person({ local: "趙六" }, { contacts: [contact("mobile", "0911000111")] }),
		);
		const merged = await add(person({ latin: "Liu Zhao" }));
		await mergePeople(ctx, kept, merged, "owner");
		const found = await getPerson(ctx.db, merged);
		expect(found.id).toBe(kept);
		expect(found.name).toEqual({ local: "趙六", latin: "Liu Zhao" });
		expect(await names()).toEqual(["趙六"]);
		await expect(getPerson(ctx.db, "no-such-id")).rejects.toMatchObject({ code: "not_found" });
	});

	it("completes the matching reminder with the contact actor, group and full edit snapshots", async () => {
		const followup = { date: "2026-12-25", note: "測試研討會" };
		const id = await add({
			...wangDaming(),
			nextFollowupDate: followup.date,
			nextFollowupNote: followup.note,
		});
		const before = await snapshotPersonEdit(ctx.db, id);
		expect(await names({ q: followup.note })).toHaveLength(1);
		const actor = "token:assistant";
		const day = "2026-12-26";
		const result = await markContacted(ctx, id, day, actor, followup);
		expect(result).toMatchObject({
			lastContactedDate: day,
			nextFollowupDate: null,
			nextFollowupNote: "",
		});
		expect(await names({ q: followup.note })).toEqual([]);
		const changes = await ctx.db
			.selectFrom("change_log")
			.selectAll()
			.where("entity_id", "=", id)
			.where("actor", "=", actor)
			.orderBy("id")
			.execute();
		expect(changes).toHaveLength(2);
		const [contact, update] = changes;
		expect(contact).toMatchObject({ action: "contacted", entity_type: "person" });
		expect(JSON.parse(contact?.after_json ?? "null")).toEqual({ lastContactedDate: day });
		expect(update).toMatchObject({
			action: "update",
			group_id: contact?.group_id,
			entity_type: "person",
		});
		expect(JSON.parse(update?.before_json ?? "null")).toEqual({
			...before,
			lastContactedDate: day,
		});
		expect(JSON.parse(update?.after_json ?? "null")).toEqual(await snapshotPersonEdit(ctx.db, id));
	});

	it.each([
		{ date: "2026-12-27", note: "Review" },
		{ date: "2026-12-25", note: "Review later" },
		null,
	])("logs contact alone for a different or absent reminder %j", async (followup) => {
		const current = { nextFollowupDate: "2026-12-25", nextFollowupNote: "Review" };
		const id = await add(person({ latin: "Example" }, current));
		expect(await markContacted(ctx, id, null, "owner", followup)).toMatchObject({
			...current,
			lastContactedDate: "2026-12-26",
		});
		expect(
			await ctx.db
				.selectFrom("change_log")
				.select("action")
				.where("entity_id", "=", id)
				.orderBy("id")
				.execute(),
		).toEqual([{ action: "create" }, { action: "contacted" }]);
	});

	it("refuses to complete a merged person's reminder", async () => {
		const kept = await add(person({ local: "測試甲" }));
		const merged = await add(person({ latin: "Example" }));
		await mergePeople(ctx, kept, merged, "owner");
		await expect(
			markContacted(ctx, merged, null, "owner", { date: "2026-12-25", note: "" }),
		).rejects.toMatchObject({ code: "conflict", status: 409 });
		expect((await getPerson(ctx.db, kept)).lastContactedDate).toBeNull();
	});

	it("refuses to save over a newer version, and records being in touch", async () => {
		const id = await add(person({ local: "王大明" }));
		const loaded = await getPerson(ctx.db, id);
		clock += 60_000;
		await markContacted(ctx, id, null, "owner");
		const after = await getPerson(ctx.db, id);
		// 09:02 UTC on the 26th is still the 26th in Taipei.
		expect(after.lastContactedDate).toBe("2026-12-26");

		const stale = savePerson(
			ctx,
			id,
			{ edit: person({ local: "王大明" }, { note: "舊版" }), baseUpdatedAt: loaded.updatedAt },
			"owner",
		);
		await expect(stale).rejects.toBeInstanceOf(AppError);
		await expect(stale).rejects.toMatchObject({ code: "conflict" });

		clock += 60_000;
		const saved = await savePerson(
			ctx,
			id,
			{
				edit: person({ local: "王大明" }, { note: "新版", lastContactedDate: "2026-12-26" }),
				baseUpdatedAt: after.updatedAt,
			},
			"owner",
		);
		expect(saved.note).toBe("新版");
	});
});
