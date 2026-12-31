import { afterEach, describe, expect, it } from "vitest";
import { type RecordingLlm, recordingLlm } from "../../../test/helpers/llm.ts";
import {
	contact,
	everyWord,
	identity,
	ouyang,
	PRIVATE,
	person,
	wangDaming,
} from "../../../test/helpers/people.ts";
import { createTestRuntime, type TestRuntime } from "../../../test/helpers/runtime.ts";
import { readsTable } from "../../../test/helpers/staging.ts";
import { MOCK_API_KEY } from "../../../tools/mock-upstream/server.ts";
import { rejection, useMockUpstream } from "../../../tools/mock-upstream/testkit.ts";
import { type AskResult, askRequestSchema } from "../../shared/api.ts";
import type { PersonEdit } from "../../shared/edit.ts";
import { AppError } from "../../shared/errors.ts";
import type { QuestionReading } from "../assist/question.ts";
import type { AppContext } from "../context.ts";
import type { Logger } from "../log.ts";
import { askPeople, queryFromReading } from "./ask.ts";
import { savePerson } from "./people.ts";
import { writeSetting } from "./settings.ts";
import { createTag, listTags } from "./tags.ts";

/** A complete answer as a model would give it, with the parts a test cares about replaced. */
function answer(parts: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		isSearch: true,
		understood: "",
		keywords: [],
		tags: [],
		organizationKinds: [],
		receivedFrom: "",
		receivedTo: "",
		contactedFrom: "",
		contactedTo: "",
		notContactedSince: "",
		followup: "any",
		face: "any",
		sort: "name",
		...parts,
	};
}

const groups = (...sets: string[][]) => sets.map((alternatives) => ({ alternatives }));

describe("asking for people in your own words", () => {
	let runtime: TestRuntime | undefined;
	let ctx: AppContext;
	let clock = 0;
	const logged: Array<{ message: string; fields: Record<string, unknown> }> = [];

	const log: Logger = {
		debug() {},
		info(message, fields = {}) {
			logged.push({ message, fields });
		},
		warn() {},
		error() {},
	};

	async function open(env: Record<string, string> = {}, at = "2026-12-26T09:00:00.000Z") {
		clock = Date.parse(at);
		runtime = await createTestRuntime(
			{ MYNETWORK_TIME_ZONE: "Asia/Taipei", ...env },
			{ now: () => new Date(clock), log },
		);
		ctx = runtime.ctx;
		logged.length = 0;
	}

	afterEach(async () => {
		await runtime?.dispose();
		runtime = undefined;
	});

	const add = async (edit: PersonEdit) => {
		clock += 60_000;
		return (await savePerson(ctx, null, { edit, baseUpdatedAt: null }, "owner")).id;
	};
	const ask = (llm: RecordingLlm | undefined, question: string, limit?: number) =>
		askPeople(
			ctx,
			askRequestSchema.parse({ question, ...(limit === undefined ? {} : { limit }) }),
			llm === undefined ? {} : { llm },
		);
	const found = (result: AskResult) =>
		result.people.items.map((item) => item.name.local || item.name.latin);
	const tagId = async (name: string, category: string) => {
		const tag = (await listTags(ctx.db)).find(
			(item) => item.name === name && item.category === category,
		);
		if (tag === undefined) throw new Error(`No ${category} tag named ${name}`);
		return tag.id;
	};

	/** 王大明 in Taipei (客戶, 半導體), 林小美 in Taichung (供應商), 歐陽芷晴 in Kaohsiung (客戶). */
	async function threePeople() {
		await add(wangDaming());
		await add(
			person(
				{ local: "林小美", latin: "May Lin" },
				{
					identities: [
						identity({ local: "另一家貿易有限公司" }, [{ local: "業務經理" }], {
							contacts: [contact("address", "台中市西屯區市政路1號")],
						}),
					],
					tags: [{ name: "供應商", category: "relationship", source: "user" }],
				},
			),
		);
		await add(ouyang());
	}

	it("is refused without an AI provider, and says that keyword search needs none", async () => {
		await open();
		await threePeople();
		const error = await rejection(ask(undefined, "台北的客戶"));
		expect(error).toBeInstanceOf(AppError);
		expect(error).toMatchObject({ code: "not_configured", details: { feature: "ask" } });
		expect((error as AppError).message).toContain("Keyword search works without one");
	});

	it("runs the filters the provider answers with, and returns them with the people", async () => {
		await open();
		await threePeople();
		const llm = recordingLlm(
			answer({
				understood: "在台北的客戶",
				keywords: groups(["台北", "臺北", "Taipei"]),
				tags: ["客户"],
			}),
		);

		const result = await ask(llm, "誰是台北的客戶？");

		expect(found(result)).toEqual(["王大明"]);
		expect(result.people.total).toBe(1);
		expect(result.understood).toBe("在台北的客戶");
		expect(result.fallback).toBe(false);
		expect(result.query).toMatchObject({
			q: "",
			any: [["台北", "Taipei"]],
			tagIds: [await tagId("客戶", "relationship")],
			orgKinds: [],
			sort: "name",
			limit: 50,
		});
		expect(llm.requests).toHaveLength(1);
	});

	it("sends the provider the question and the tag names, and nothing about any contact", async () => {
		await open();
		await threePeople();
		const llm = recordingLlm(answer({ understood: "所有客戶", tags: ["客戶"] }));

		const result = await ask(llm, "我有哪些客戶？");

		// The person is stored and found; it is the prompt that must not know them.
		expect(found(result)).toEqual(["王大明", "歐陽芷晴"]);
		expect(llm.requests).toHaveLength(1);
		expect(llm.requests[0]?.images).toEqual([]);
		const sent = llm.sent();
		expect(sent).toContain("我有哪些客戶？");
		for (const name of ["客戶", "供應商", "半導體"]) expect(sent).toContain(`\n${name}\n`);
		const lower = sent.toLowerCase();
		for (const [field, value] of Object.entries(PRIVATE)) {
			expect(lower.includes(value.toLowerCase()), `${field} was sent to the provider`).toBe(false);
		}
		for (const value of ["王大明", "David Wang", "範例科技", "Example Technology", "0912"]) {
			expect(lower.includes(value.toLowerCase()), `${value} was sent to the provider`).toBe(false);
		}
		// Nor a part of any of it: no digit run of a phone number, no word of a name or an address.
		for (const part of [
			"歐陽",
			"芷晴",
			"Ouyang",
			"鯨落",
			"Whalefall",
			"5550",
			"0987",
			"濱海",
			"Binhai",
			"鼓山",
		]) {
			expect(lower.includes(part.toLowerCase()), `${part} was sent to the provider`).toBe(false);
		}
	});

	it("keeps the question and the answer out of the log", async () => {
		await open();
		await threePeople();
		logged.length = 0;
		// Two people are found and one is on the page: the log counts the people found.
		await ask(
			recordingLlm(
				answer({ understood: "找歐陽芷晴或王大明", keywords: groups(["歐陽芷晴", "王大明"]) }),
			),
			"歐陽芷晴和王大明的電話是多少",
			1,
		);
		expect(logged).toEqual([
			{
				message: "a question was turned into a search",
				fields: {
					model: "recorded-model",
					inputTokens: 120,
					outputTokens: 40,
					fallback: false,
					found: 2,
				},
			},
		]);
	});

	it("filters by a tag only when its name means one tag", async () => {
		await open();
		await add(
			person({ local: "甲" }, { tags: [{ name: "南部", category: "region", source: "user" }] }),
		);
		await add(
			person({ local: "乙" }, { tags: [{ name: "南部", category: "custom", source: "user" }] }),
		);
		await add(
			person({ local: "丙" }, { tags: [{ name: "北部", category: "region", source: "user" }] }),
		);
		await add(person({ local: "丁" }, { note: "老家在北部" }));

		// Two tags are called 南部: filtering by both would ask for people who carry both.
		const shared = await ask(recordingLlm(answer({ tags: ["南部"] })), "南部的人");
		expect(found(shared)).toEqual(["乙", "甲"]);
		expect(shared.query).toMatchObject({ tagIds: [], any: [["南部"]] });
		// The prompt offers the name once.
		const llm = recordingLlm(answer({ tags: ["北部"] }));
		const single = await ask(llm, "北部的人");
		expect(
			llm
				.sent()
				.split("\n")
				.filter((line) => line === "南部"),
		).toHaveLength(1);
		// One tag is called 北部: the person who only mentions the word is not tagged with it.
		expect(found(single)).toEqual(["丙"]);
		expect(single.query).toMatchObject({ tagIds: [await tagId("北部", "region")], any: [] });
	});

	it("lists everyone when the question asks for everyone, in the order it asks for", async () => {
		await open();
		await threePeople();
		const result = await ask(
			recordingLlm(answer({ understood: "所有聯絡人，最近更新的在前", sort: "recent" })),
			"列出所有人，最新的排前面",
		);
		expect(result.fallback).toBe(false);
		expect(found(result)).toEqual(["歐陽芷晴", "林小美", "王大明"]);
		expect(result.query).toMatchObject({ q: "", any: [], tagIds: [], sort: "recent" });
	});

	it("searches word for word when the provider could not read the question as a search", async () => {
		await open();
		await threePeople();
		const unread = answer({ isSearch: false, understood: "看不出這是在找聯絡人" });

		const result = await ask(recordingLlm(unread), "  林小美 ");
		expect(result.fallback).toBe(true);
		expect(result.understood).toBe("看不出這是在找聯絡人");
		expect(result.query).toMatchObject({ q: "林小美", any: [], tagIds: [], sort: "name" });
		expect(found(result)).toEqual(["林小美"]);

		// Filters win over the model's own doubt: they are shown, and the owner can remove them.
		const doubtful = await ask(
			recordingLlm(answer({ isSearch: false, keywords: groups(["台中"]) })),
			"台中",
		);
		expect(doubtful.fallback).toBe(false);
		expect(found(doubtful)).toEqual(["林小美"]);
	});

	it("requires the thirteenth word in a fallback search", async () => {
		await open();
		await add(person({ local: everyWord.query }));
		await add(person({ local: everyWord.other }));
		const result = await ask(recordingLlm(answer({ isSearch: false })), everyWord.query);
		expect(found(result)).toEqual([everyWord.query]);
	});

	it("searches at the fallback limit and refuses a longer question before reading people", async () => {
		await open();
		const exact = `${"林".repeat(198)}𠮷`;
		await add(person({ local: "星星" }, { note: exact }));
		let searches = 0;
		ctx = {
			...ctx,
			db: ctx.db.withPlugin({
				transformQuery({ node }) {
					if (readsTable("person")(node)) searches++;
					return node;
				},
				async transformResult({ result }) {
					return result;
				},
			}),
		};
		const unread = () => recordingLlm(answer({ isSearch: false }));
		await expect(ask(unread(), exact)).resolves.toMatchObject({
			fallback: true,
			query: { q: exact },
			people: { total: 1, items: [{ name: { local: "星星" } }] },
		});
		expect(searches).toBeGreaterThan(0);
		searches = 0;
		for (const question of [`${exact}甲`, `${"林".repeat(199)}𠮷`]) {
			await expect(ask(unread(), question)).rejects.toMatchObject({
				code: "bad_request",
				details: { reason: "ask_fallback_length", limit: 200 },
			});
			expect(searches).toBe(0);
		}
		await expect(
			ask(recordingLlm(answer({ keywords: groups(["星星"]) })), `${exact}甲`),
		).resolves.toMatchObject({ fallback: false, people: { total: 1 } });
	});

	it("gives the provider today's date where the owner lives, their language and their tags, most used first", async () => {
		// 17:30 UTC on the 26th is already the 27th, a Sunday, in Taipei.
		await open({}, "2026-12-26T17:30:00.000Z");
		await threePeople();
		await createTag(ctx, { name: "合作夥伴", category: "relationship" }, "owner");
		const llm = recordingLlm(answer({ tags: ["客戶"] }));
		await ask(llm, "客戶");
		const prompt = llm.requests[0]?.prompt ?? "";
		expect(prompt.split("\n")[0]).toBe("Today is 2026-12-27, a Sunday.");
		expect(prompt).toContain('Write "understood" in Traditional Chinese (繁體中文).');
		// 客戶 is on two people, 半導體 and 供應商 on one each, 合作夥伴 on nobody.
		expect(prompt).toContain("The user's tags, one per line:\n客戶\n半導體\n供應商\n合作夥伴\n");

		await writeSetting(ctx.db, ctx.now().toISOString(), "preferences", {
			showLocalNumbers: false,
			defaultRegion: "TW",
			language: "en",
		});
		await ask(llm, "customers");
		expect(llm.requests[1]?.prompt).toContain('Write "understood" in English.');
	});

	it("returns one page of the size asked for and says how many there are in all", async () => {
		await open();
		await threePeople();
		const result = await ask(recordingLlm(answer({ tags: ["客戶"] })), "客戶", 1);
		expect(found(result)).toEqual(["王大明"]);
		expect(result.people.total).toBe(2);
		expect(result.people.nextCursor).not.toBeNull();
		expect(result.query.limit).toBe(1);

		// The same when the question is searched word for word.
		const unread = await ask(recordingLlm(answer({ isSearch: false })), "example", 1);
		expect(unread.fallback).toBe(true);
		expect(unread.people.items).toHaveLength(1);
		expect(unread.people.total).toBe(2);
		expect(unread.query.limit).toBe(1);
	});

	it("passes on the provider's failure instead of answering with something else", async () => {
		await open();
		await threePeople();
		const down = new AppError("upstream_failed", "The provider answered with an error", {
			details: { status: 503 },
		});
		expect(await rejection(ask(recordingLlm(down), "台北的客戶"))).toBe(down);
		expect(logged).toEqual([]);

		const controller = new AbortController();
		controller.abort(new Error("the owner left the page"));
		const llm = recordingLlm(answer());
		expect(
			await rejection(
				askPeople(ctx, askRequestSchema.parse({ question: "客戶" }), {
					llm,
					signal: controller.signal,
				}),
			),
		).toMatchObject({ message: "the owner left the page" });
		expect(llm.requests[0]?.signal).toBe(controller.signal);
	});
});

describe("the filters a reading becomes", () => {
	const reading: QuestionReading = {
		isSearch: true,
		understood: "",
		keywords: [["台北", "Taipei"]],
		tags: ["客戶", "ＶＩＰ", "沒有這個"],
		organizationKinds: ["foundation", "association"],
		receivedFrom: "2025-01-01",
		receivedTo: "2025-12-31",
		contactedFrom: null,
		contactedTo: "2026-06-30",
		notContactedSince: null,
		followup: "due",
		face: "with",
		sort: "followup",
	};
	const tags = [
		{ id: "t-customer", name: "客戶" },
		{ id: "t-vip-1", name: "VIP" },
		{ id: "t-vip-2", name: "vip" },
	];

	it("carries every filter over, and turns a tag it cannot pin down into a word", () => {
		expect(queryFromReading(reading, tags, 20)).toEqual({
			q: "",
			any: [["台北", "Taipei"], ["ＶＩＰ"], ["沒有這個"]],
			tagIds: ["t-customer"],
			orgKinds: ["foundation", "association"],
			status: "active",
			self: "exclude",
			followup: "due",
			face: "with",
			receivedFrom: "2025-01-01",
			receivedTo: "2025-12-31",
			contactedTo: "2026-06-30",
			sort: "followup",
			limit: 20,
		});
	});

	it("rejects an oversized tag filter before querying and keeps exactly 50 tags", () => {
		const known = Array.from({ length: 51 }, (_, i) => ({ name: `Test ${i}`, id: `t-${i}` }));
		const find = (count: number) =>
			queryFromReading(
				{ ...reading, tags: known.slice(0, count).map(({ name }) => name) },
				known,
				20,
			);
		expect(find(50).tagIds).toEqual(known.slice(0, 50).map(({ id }) => id));
		expect(() => find(51)).toThrowError(
			expect.objectContaining({
				code: "upstream_failed",
				details: { reason: "ask_tags", limit: 50 },
			}),
		);
	});

	it("counts an ambiguous tag only once when the same keyword is present", () => {
		const keywords = Array.from({ length: 7 }, (_, i) => [`group${i}`]);
		keywords.push(["vip"]);
		expect(queryFromReading({ ...reading, tags: ["ＶＩＰ"], keywords }, tags, 20).any).toEqual(
			keywords,
		);
	});

	it("includes ambiguous tags in the interpretation group limit", () => {
		const keywords = Array.from({ length: 8 }, (_, i) => [`group${i}`]);
		const withTag = { ...reading, tags: ["VIP"], keywords };
		expect(
			queryFromReading({ ...withTag, keywords: keywords.slice(1) }, tags, 20).any,
		).toHaveLength(8);
		expect(() => queryFromReading(withTag, tags, 20)).toThrowError(
			expect.objectContaining({
				code: "upstream_failed",
				details: { reason: "ask_groups", limit: 8 },
			}),
		);
	});

	it("leaves a date out when the reading has none", () => {
		const query = queryFromReading(
			{
				...reading,
				receivedFrom: null,
				receivedTo: null,
				contactedFrom: "2026-01-01",
				notContactedSince: "2026-03-01",
			},
			tags,
			50,
		);
		expect(query).not.toHaveProperty("receivedFrom");
		expect(query).not.toHaveProperty("receivedTo");
		expect(query).toMatchObject({
			contactedFrom: "2026-01-01",
			contactedTo: "2026-06-30",
			notContactedSince: "2026-03-01",
		});
	});
});

describe("asking through the configured provider", () => {
	const mock = useMockUpstream();
	let runtime: TestRuntime | undefined;

	afterEach(async () => {
		await runtime?.dispose();
		runtime = undefined;
	});

	async function open() {
		runtime = await createTestRuntime({
			MYNETWORK_TIME_ZONE: "Asia/Taipei",
			MYNETWORK_AI_PROVIDER: "openai-compatible",
			MYNETWORK_AI_MODEL: "mock-gpt-small",
			MYNETWORK_AI_API_KEY: MOCK_API_KEY,
			MYNETWORK_AI_BASE_URL: mock().url,
		});
		const ctx = runtime.ctx;
		await savePerson(ctx, null, { edit: wangDaming(), baseUpdatedAt: null }, "owner");
		await savePerson(ctx, null, { edit: ouyang(), baseUpdatedAt: null }, "owner");
		return ctx;
	}

	it("makes one request without pictures and finds the people it describes", async () => {
		const ctx = await open();
		mock().control.enqueue({
			value: answer({ understood: "基金會或協會的人", organizationKinds: ["association"] }),
		});

		const result = await askPeople(ctx, askRequestSchema.parse({ question: "誰在協會？" }));

		expect(result.people.items.map((item) => item.name.local)).toEqual(["王大明"]);
		expect(result.query.orgKinds).toEqual(["association"]);
		expect(result.fallback).toBe(false);
		expect(mock().control.requests).toHaveLength(1);
		expect(mock().control.requests[0]).toMatchObject({
			provider: "openai-compatible",
			model: "mock-gpt-small",
			schemaName: "contact_search",
			imageCount: 0,
			responseStatus: 200,
		});
	});

	const words = (n: number) => Array.from({ length: n }, (_, i) => `星團${i}`);
	it.each([
		["ask_word_length", 60, (n: number) => [["長".repeat(n)]]],
		["ask_alternatives", 8, (n: number) => [words(n)]],
		["ask_groups", 8, (n: number) => words(n).map((word) => [word])],
		["ask_summary_length", 300, () => [["王"]]],
	] as const)(
		"uses the interpretation limit and refuses the whole reply beyond it for %s",
		async (reason, limit, makeGroups) => {
			const ctx = await open();
			const summary = (n: number) => (reason === "ask_summary_length" ? "讀".repeat(n) : "搜尋");
			const read = (n: number) => {
				mock().control.enqueue({
					value: answer({
						keywords: groups(...makeGroups(n)),
						understood: summary(n),
						organizationKinds: ["association"],
					}),
				});
				return askPeople(ctx, askRequestSchema.parse({ question: "誰在協會？" }));
			};
			await expect(read(limit)).resolves.toMatchObject({
				query: { any: makeGroups(limit) },
				understood: summary(limit),
			});
			await expect(read(limit + 1)).rejects.toMatchObject({
				code: "upstream_failed",
				details: { reason, limit },
			});
			expect(mock().control.requests).toHaveLength(2);
		},
	);

	it("tries a failing provider once more and then reports the failure", async () => {
		const ctx = await open();
		mock().control.enqueue({ status: 503 }, { status: 503 }, { status: 503 });
		const error = await rejection(askPeople(ctx, askRequestSchema.parse({ question: "客戶" })));
		expect(error).toMatchObject({ code: "upstream_failed" });
		expect(mock().control.requests.map((request) => request.responseStatus)).toEqual([503, 503]);
	});

	it("does not repeat a request the provider refuses outright", async () => {
		const ctx = await open();
		mock().control.enqueue({ status: 401 });
		const error = await rejection(askPeople(ctx, askRequestSchema.parse({ question: "客戶" })));
		expect(error).toMatchObject({ code: "upstream_failed" });
		expect(mock().control.requests).toHaveLength(1);
	});
});
