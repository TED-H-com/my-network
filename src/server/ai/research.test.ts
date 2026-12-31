import { describe, expect, it, vi } from "vitest";
import { MOCK_API_KEY, type MockStep } from "../../../tools/mock-upstream/server.ts";
import { useMockUpstream as mockUpstream } from "../../../tools/mock-upstream/testkit.ts";
import { createStructuredLLM } from "./factory.ts";

const mock = mockUpstream();
const url = "https://example.org/journal";
const source = { url, title: "Journal" };
const marker = { ...source, type: "url_citation", start_index: 4, end_index: 7 };
function message(text: string, annotations: unknown[], extra: object = {}) {
	return {
		type: "message",
		status: "completed",
		content: [{ type: "output_text", text, annotations }],
		...extra,
	};
}
function search(urls: string[]) {
	return {
		type: "web_search_call",
		status: "completed",
		action: { type: "search", sources: urls.map((url) => ({ type: "url", url })) },
	};
}
function results(urls: string[]) {
	return {
		type: "web_search_tool_result",
		content: urls.map((url) => ({ type: "web_search_result", url })),
	};
}
function block(text: string, urls: string[], title = "Journal") {
	return {
		type: "text",
		text,
		citations: urls.map((url) => ({ type: "web_search_result_location", url, title })),
	};
}
function research(provider: "openai" | "anthropic", step: MockStep = {}, onUsage = vi.fn()) {
	mock().control.enqueue(step);
	const llm = createStructuredLLM({
		provider,
		model: "mock-model",
		baseUrl: mock().url,
		apiKey: MOCK_API_KEY,
		maxRetries: 0,
	});
	if (!llm.research) throw new Error("Missing capability");
	return llm.research({ prompt: "Public facts" }, onUsage);
}

describe.each(["anthropic", "openai"] as const)("%s research", (provider) => {
	it("requests search without a schema and keeps only cited facts backed by this response", async () => {
		const report = vi.fn();
		await expect(research(provider, { rejectJsonSchema: true }, report)).resolves.toEqual({
			model: "mock-model",
			findings: [
				{ text: "Edits the journal.", sources: [source] },
				{ text: "Founded the journal.", sources: [source] },
			],
		});
		const req = mock().control.requests[0];
		expect(req?.body).toEqual(
			provider === "anthropic"
				? {
						model: "mock-model",
						messages: [{ role: "user", content: "Public facts" }],
						max_tokens: expect.any(Number),
						tools: [{ type: "web_search_20250305", name: "web_search", max_uses: 5 }],
					}
				: {
						model: "mock-model",
						input: "Public facts",
						store: false,
						max_output_tokens: expect.any(Number),
						tools: [{ type: "web_search" }],
						include: ["web_search_call.action.sources"],
					},
		);
		expect(report).toHaveBeenCalledExactlyOnceWith({ model: "mock-model", usage: req?.usage });
	});
	const failed = {
		content: { type: "web_search_tool_result", content: { error_code: "unavailable" } },
		output: { ...search([url]), status: "failed" },
	};
	const unrelated = "https://EXAMPLE.org/journal";
	it.each([
		{ name: "no search call", content: [], output: [] },
		{
			name: "missing sources",
			content: [{ type: "server_tool_use", name: "web_search" }],
			output: [{ ...search([]), action: { type: "search" } }],
		},
		{
			name: "no result payload",
			content: [{ type: "web_search_tool_result" }],
			output: [{ type: "web_search_call", status: "completed" }],
		},
		{ name: "empty sources", content: [results([])], output: [search([])] },
		{
			name: "different URL spelling",
			content: [results([unrelated])],
			output: [search([unrelated])],
		},
		{
			name: "only a failed call matches",
			content: [failed.content, results([])],
			output: [failed.output, search([])],
		},
	])("rejects a citation with $name", async ({ content, output }) => {
		const report = vi.fn();
		await expect(
			research(
				provider,
				{
					research: {
						content: [...content, block("Fact", [url])],
						output: [...output, message("Fact[1]", [marker])],
					},
				},
				report,
			),
		).rejects.toMatchObject({ details: { reason: "incomplete" } });
		expect(report).toHaveBeenCalledTimes(1);
	});
	it("uses only exact matches from completed searches alongside failed calls", async () => {
		const report = vi.fn();
		const result = await research(
			provider,
			{
				research: {
					content: [
						failed.content,
						results([url]),
						block("Fact", [url, unrelated]),
						block("Fake", [unrelated]),
					],
					output: [
						failed.output,
						search([url]),
						message("Fact[1]", [marker, { ...marker, url: unrelated }]),
						message("Fake[1]", [{ ...marker, url: unrelated }]),
					],
				},
			},
			report,
		);
		expect(result.findings).toEqual([{ text: "Fact", sources: [source] }]);
		expect(report).toHaveBeenCalledTimes(1);
	});
	function cited(facts: string[], urls = [url], title = source.title) {
		return {
			research: {
				content: [results(urls), ...facts.map((text) => block(text, urls, title))],
				output: [
					search(urls),
					...facts.map((t) =>
						message(
							`${t}[1]`,
							urls.map((url) => ({
								...marker,
								url,
								title,
								start_index: t.length,
								end_index: t.length + 3,
							})),
						),
					),
				],
			},
		};
	}
	it("drops unsafe URLs and deduplicates before counting sources", async () => {
		const allowed = [url, ...["a", "b", "c", "d"].map((s) => url + s)];
		const urls = [
			"http://example.org",
			"https://user@example.org",
			"https://:pw@example.org",
			"https://[bad",
			"https://example.org/a b",
			"https://example.org/\\bad",
			"https://example.org/\0bad",
			url,
			...allowed,
			url,
		];
		await expect(research(provider, cited(["", "Fact"], urls))).resolves.toMatchObject({
			findings: [{ text: "Fact", sources: allowed.map((url) => ({ ...source, url })) }],
		});
	});
	it.each([
		{
			limit: "facts",
			max: 12,
			step: (n: number) => cited(Array.from({ length: n }, (_, i) => String(i))),
		},
		{
			limit: "fact",
			max: 1000,
			step: (n: number) => cited(["Valid", "😀".repeat(500).padEnd(n, "x")]),
		},
		{
			limit: "sources",
			max: 5,
			step: (n: number) =>
				cited(
					["Fact"],
					Array.from({ length: n }, (_, i) => url + i),
				),
		},
		{ limit: "url", max: 2048, step: (n: number) => cited(["Fact"], [url, url.padEnd(n, "x")]) },
		{ limit: "title", max: 2048, step: (n: number) => cited(["Fact"], [url], "x".repeat(n)) },
	] as const)(
		"keeps the $limit bound and refuses the whole answer one over",
		async ({ limit, max, step }) => {
			const report = vi.fn();
			const length = research(provider, step(max), report).then(({ findings }) => {
				const last = findings.at(-1);
				return {
					facts: findings.length,
					fact: last?.text.length,
					sources: last?.sources.length,
					url: last?.sources.at(-1)?.url.length,
					title: last?.sources[0]?.title.length,
				}[limit];
			});
			await expect(length).resolves.toBe(max);
			expect(report).toHaveBeenCalledTimes(1);
			report.mockClear();
			await expect(research(provider, step(max + 1), report)).rejects.toMatchObject({
				details: { reason: "incomplete", stop: limit },
			});
			expect(report).toHaveBeenCalledTimes(1);
		},
	);
	it("reports usage before rejecting incomplete and refused answers and maps HTTP errors", async () => {
		const report = vi.fn();
		await expect(research(provider, { body: "truncated" }, report)).rejects.toMatchObject({
			details: { reason: "incomplete" },
		});
		expect(report).toHaveBeenCalledTimes(1);
		await expect(research(provider, { body: "refusal" })).rejects.toMatchObject({
			details: { reason: "refused" },
		});
		await expect(research(provider, { status: 401 })).rejects.toMatchObject({
			details: { reason: "auth" },
		});
		await expect(research(provider, { status: 429 })).rejects.toMatchObject({
			code: "rate_limited",
		});
		await expect(research(provider, { status: 503 })).rejects.toMatchObject({
			details: { reason: "server" },
		});
		await expect(research(provider, { body: "empty" })).resolves.toMatchObject({ findings: [] });
	});
	it("bounds total entries and text before extracting findings", async () => {
		const report = vi.fn();
		const run = (n: number, size: number) => {
			report.mockClear();
			const text = "a".repeat(size);
			const rest = Array.from({ length: n }, () => ({ type: "thinking" }));
			return research(
				provider,
				{
					research: {
						content: [{ type: "text", text }, ...rest],
						output: [message(text, []), ...rest.slice(1)],
					},
				},
				report,
			);
		};
		await expect(run(511, 65536)).resolves.toMatchObject({ findings: [] });
		expect(report).toHaveBeenCalledTimes(1);
		await expect(run(512, 65536)).rejects.toMatchObject({
			details: { reason: "incomplete", stop: "entries" },
		});
		expect(report).toHaveBeenCalledTimes(1);
		await expect(run(511, 65537)).rejects.toMatchObject({
			details: { reason: "incomplete", stop: "text" },
		});
		expect(report).toHaveBeenCalledTimes(1);
	});
});
it("rejects malformed answer lists and non-text output as incomplete", async () => {
	for (const content of [
		[{ type: "text", text: "Fact", citations: {} }],
		[{ type: "text", text: null, citations: [] }],
	]) {
		await expect(research("anthropic", { research: { content } })).rejects.toMatchObject({
			details: { reason: "incomplete" },
		});
	}
});
it("Claude requires search evidence, a web citation and a finished turn", async () => {
	const run = (content: unknown[]) => research("anthropic", { research: { content } });
	await expect(research("anthropic", { research: { pauseTurn: true } })).rejects.toMatchObject({
		details: { reason: "incomplete" },
	});
	await expect(
		run([{ type: "web_search_tool_result", content: { error_code: "unavailable" } }]),
	).rejects.toMatchObject({ details: { reason: "server" } });
	// A refused extra search keeps the findings of the searches that ran.
	expect(
		(
			await run([
				results([url]),
				{ type: "web_search_tool_result", content: { error_code: "max_uses_exceeded" } },
				block("Fact", [url]),
			])
		).findings,
	).toEqual([{ text: "Fact", sources: [source] }]);

	expect(
		(
			await run([
				results([url]),
				{ type: "text", text: "Fake", citations: [{ ...source, type: "char_location" }] },
				block("Fact", [url, `${url}x`]),
			])
		).findings,
	).toEqual([{ text: "Fact", sources: [source] }]);
});
it("OpenAI removes overlapping markers per paragraph and ignores commentary and non-web citations", async () => {
	const part = message("Fact[1] here\r\n \r\nNo evidence", [
		marker,
		{ ...marker, start_index: 5 },
		// A bogus end offset must not turn the preceding words into a cited fact.
		{ ...marker, start_index: 20, end_index: 50 },
	]);
	const run = (...output: unknown[]) => research("openai", { research: { output } });
	const ignore = message("Fake[1]", [marker], { phase: "commentary" });
	expect(
		(
			await run(
				search([url]),
				ignore,
				part,
				message("Fake[1]", [{ ...marker, type: "file_citation" }]),
			)
		).findings,
	).toEqual([{ text: "Fact here", sources: [source] }]);

	expect((await run(search([]), part, search([url]))).findings).toHaveLength(1);
	await expect(run({ ...part, status: "incomplete" })).rejects.toMatchObject({
		details: { reason: "incomplete" },
	});
	await expect(run({ ...search([]), status: "incomplete" })).rejects.toMatchObject({
		details: { reason: "incomplete" },
	});
	await expect(run({ ...search([]), status: "failed" })).rejects.toMatchObject({
		details: { reason: "server" },
	});
	// A failed search beside a completed one keeps the cited paragraph.
	expect(
		(await run({ ...search([]), status: "failed" }, search([url]), part)).findings,
	).toHaveLength(1);
});

it("keeps title and URL bounds independent, drops invalid facts and ignores unrelated evidence", async () => {
	const urls = [url, `${url}/2`, `${url}/3`];
	const citations = urls.map((url, i) => ({
		url,
		type: "web_search_result_location",
		title: i === 0 ? "a".repeat(2048) : i === 1 ? null : "Bad\0title",
	}));
	const content = [
		results(urls),
		{ type: "text", text: "Valid", citations },
		block("Invalid\0text", urls),
		{
			type: "text",
			text: "Malformed",
			citations: [{ type: "web_search_result_location", url: null }],
		},
		{ type: "web_search_tool_result", content: [{ type: "other", url: "https://example.org" }] },
		block("No evidence", ["https://example.org"]),
	];
	await expect(research("anthropic", { research: { content } })).resolves.toMatchObject({
		findings: [
			{
				text: "Valid",
				sources: urls.map((url, i) => ({ url, title: i === 0 ? "a".repeat(2048) : "" })),
			},
		],
	});
	const output = [
		{
			type: "web_search_call",
			status: "completed",
			action: { type: "search", sources: [{ type: "other", url }] },
		},
		message("Fact[1]", [marker]),
	];
	await expect(research("openai", { research: { output } })).rejects.toMatchObject({
		details: { reason: "incomplete" },
	});
});

it("removes markers at the start, middle and end and only keeps paragraphs they overlap", async () => {
	const text = "Uncited.\n\n[1]Fact [2]here.\n\nNext.[3]\n\nAlso uncited.";
	const annotations = [3, 1, 2].map((n) => {
		const start_index = text.indexOf(`[${n}]`);
		return { ...marker, start_index, end_index: start_index + 3, url: `${url}/${n}` };
	});
	const output = [search(annotations.map((a) => a.url)), message(text, annotations)];
	const expected = (i: number) => ({ ...source, url: `${url}/${i}` });
	expect((await research("openai", { research: { output } })).findings).toEqual([
		{ text: "Fact here.", sources: [expected(1), expected(2)] },
		{ text: "Next.", sources: [expected(3)] },
	]);
});
