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
function block(text: string, urls: string[]) {
	return {
		type: "text",
		text,
		citations: urls.map((url) => ({ type: "web_search_result_location", url, title: "Journal" })),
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
		expect(await research(provider, { rejectJsonSchema: true }, report)).toEqual({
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
	it("drops unsafe URLs and oversized facts and caps each result at 12 facts with 5 distinct sources", async () => {
		const long = url.padEnd(2048, "x");
		const allowed = [url, long, ...["a", "b", "c", "d"].map((s) => url + s)];
		const unsafe = [
			"http://example.org",
			"https://user@example.org",
			"https://:pw@example.org",
			"https://[bad",
			"https://example.org/a b",
			"https://example.org/\\bad",
			`${long}x`,
		];
		const urls = [...unsafe, url, ...allowed];
		const at = "a".repeat(1000);
		const facts = ["", `${at}b`, at, ...Array.from({ length: 12 }, (_, i) => String(i))];
		const output = [
			search(urls),
			...facts.map((t) =>
				message(
					`${t}[1]`,
					urls.map((url) => ({ ...marker, url, start_index: t.length, end_index: t.length + 3 })),
				),
			),
		];
		const content = [results(urls), ...facts.map((t) => block(t, urls))];
		const result = await research(provider, { research: { content, output } });
		expect(result.findings).toEqual(
			facts
				.slice(2, 14)
				.map((text) => ({ text, sources: allowed.slice(0, 5).map((url) => ({ ...source, url })) })),
		);
	});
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
		expect((await research(provider, { body: "empty" })).findings).toEqual([]);
	});
	it("bounds total entries and text before extracting findings", async () => {
		const run = (n: number, size: number) => {
			const text = "a".repeat(size);
			const rest = Array.from({ length: n }, () => ({ type: "thinking" }));
			return research(provider, {
				research: {
					content: [{ type: "text", text }, ...rest],
					output: [message(text, []), ...rest.slice(1)],
				},
			});
		};
		expect((await run(511, 65536)).findings).toEqual([]);
		await expect(run(512, 65536)).rejects.toMatchObject({ details: { reason: "incomplete" } });
		await expect(run(511, 65537)).rejects.toMatchObject({ details: { reason: "incomplete" } });
	});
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
	expect((await run([block("Fact", [url])])).findings).toEqual([]);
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
it("OpenAI removes overlapping markers per paragraph and distinguishes absent and empty evidence", async () => {
	const part = message("Fact[1] here\r\n \r\nNo evidence", [
		marker,
		{ ...marker, start_index: 5 },
		// A bogus end offset must not turn the preceding words into a cited fact.
		{ ...marker, start_index: 20, end_index: 50 },
	]);
	const run = (...output: unknown[]) => research("openai", { research: { output } });
	const ignore = message("Fake[1]", [marker], { phase: "commentary" });
	expect(
		(await run(ignore, part, message("Fake[1]", [{ ...marker, type: "file_citation" }]))).findings,
	).toEqual([{ text: "Fact here", sources: [source] }]);
	expect((await run(part, search([]))).findings).toEqual([]);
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
		title: i === 2 ? null : "a".repeat(2048 + i),
	}));
	const content = [
		results(urls),
		{ type: "text", text: "Valid", citations },
		block("Invalid\0text", urls),
		{ type: "web_search_tool_result", content: [{ type: "other", url: "https://example.org" }] },
		block("No evidence", ["https://example.org"]),
	];
	expect((await research("anthropic", { research: { content } })).findings).toEqual([
		{
			text: "Valid",
			sources: urls.map((url, i) => ({ url, title: i === 0 ? "a".repeat(2048) : "" })),
		},
	]);
	const output = [
		{
			type: "web_search_call",
			status: "completed",
			action: { type: "search", sources: [{ type: "other", url }] },
		},
		message("Fact[1]", [marker]),
	];
	expect((await research("openai", { research: { output } })).findings).toEqual([]);
});

it("removes markers at the start, middle and end and only keeps paragraphs they overlap", async () => {
	const text = "Uncited.\n\n[1]Fact [2]here.\n\nNext.[3]\n\nAlso uncited.";
	const annotations = [3, 1, 2].map((n) => {
		const start_index = text.indexOf(`[${n}]`);
		return { ...marker, start_index, end_index: start_index + 3, url: `${url}/${n}` };
	});
	const output = [message(text, annotations)];
	const expected = (i: number) => ({ ...source, url: `${url}/${i}` });
	expect((await research("openai", { research: { output } })).findings).toEqual([
		{ text: "Fact here.", sources: [expected(1), expected(2)] },
		{ text: "Next.", sources: [expected(3)] },
	]);
});
