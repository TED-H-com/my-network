import type Anthropic from "@anthropic-ai/sdk";
import type OpenAI from "openai";
import { researchLimits } from "../../shared/research.ts";
import { answerError, type FailureScope, failedAnswerError } from "./errors.ts";
import type { Finding } from "./types.ts";

type Citation = { url: string; title: string | null };

// Fail closed on an oversized envelope. In particular, never stop scanning early
// and mistake an omitted search source list for permission to trust a citation.
function bounds(scope: FailureScope) {
	let entries: number = researchLimits.entries;
	let characters: number = researchLimits.text;
	return {
		list<T>(items: T[]) {
			if (!Array.isArray(items)) throw answerError(scope, "incomplete");
			if (items.length > entries) throw answerError(scope, "incomplete", "entries");
			entries -= items.length;
			return items;
		},
		text(value: string) {
			if (typeof value !== "string") throw answerError(scope, "incomplete");
			if (value.length > characters) throw answerError(scope, "incomplete", "text");
			characters -= value.length;
			return value;
		},
	};
}

function collectFindings(scope: FailureScope, evidence: Set<string>) {
	const findings: Finding[] = [];
	let cited = false;
	function add(text: string, citations: Citation[]) {
		const fact = text.trim();
		if (!fact || !citations.length || fact.includes("\0")) return;
		cited = true;
		if (fact.length > researchLimits.fact) throw answerError(scope, "incomplete", "fact");
		const sources: Finding["sources"] = [];
		for (const { url, title } of citations) {
			if (typeof url !== "string") continue;
			if (url.length > researchLimits.url) throw answerError(scope, "incomplete", "url");
			if (typeof title === "string" && title.length > researchLimits.title)
				throw answerError(scope, "incomplete", "title");
			// Compare the original strings. URL parsing validates safety only.
			if (
				!evidence.has(url) ||
				!/^https:\/\//i.test(url) ||
				/[\s\\]/.test(url) ||
				url.includes("\0") ||
				!URL.canParse(url)
			)
				continue;
			const parsed = new URL(url);
			if (parsed.username || parsed.password || sources.some((source) => source.url === url))
				continue;
			if (sources.length >= researchLimits.sources)
				throw answerError(scope, "incomplete", "sources");
			sources.push({ url, title: typeof title === "string" && !title.includes("\0") ? title : "" });
		}
		if (!sources.length) return;
		if (findings.length >= researchLimits.facts) throw answerError(scope, "incomplete", "facts");
		findings.push({ text: fact, sources });
	}
	function finish() {
		if (cited && !findings.length) throw answerError(scope, "incomplete");
		return findings;
	}
	return { add, finish };
}

export function claudeFindings(scope: FailureScope, message: Anthropic.Message) {
	if (message.stop_reason === "refusal") throw answerError(scope, "refused");
	if (message.stop_reason !== "end_turn")
		throw answerError(scope, "incomplete", message.stop_reason);
	const limit = bounds(scope);
	const blocks = limit.list(message.content);
	const evidence = new Set<string>();
	const searches = { done: 0, error: null as string | null };
	for (const block of blocks) {
		if (block.type !== "web_search_tool_result") continue;
		if (!Array.isArray(block.content)) {
			searches.error ??= block.content?.error_code ?? null;
			continue;
		}
		searches.done++;
		for (const result of limit.list(block.content)) {
			if (result.type === "web_search_result") evidence.add(result.url);
		}
	}
	// One refused search (a sixth one past max_uses, for one) costs only its own evidence.
	// The answer fails only when no search ran at all.
	if (searches.error !== null && !searches.done) throw failedAnswerError(scope, searches.error);
	const { add, finish } = collectFindings(scope, evidence);
	for (const block of blocks) {
		if (block.type !== "text") continue;
		const citations = limit
			.list(block.citations ?? [])
			.filter((c) => c.type === "web_search_result_location");
		add(limit.text(block.text), citations);
	}
	return finish();
}

type Marker = OpenAI.Responses.ResponseOutputText.URLCitation;

function paragraphs(
	text: string,
	markers: Marker[],
	add: ReturnType<typeof collectFindings>["add"],
) {
	const sorted = markers
		.filter(
			({ start_index: a, end_index: b }) =>
				Number.isInteger(a) && Number.isInteger(b) && a >= 0 && b > a && b <= text.length,
		)
		.sort((a, b) => a.start_index - b.start_index);
	let start = 0;
	// Keep offsets in the original output_text, even across CRLFs and blank lines.
	function paragraph(end: number) {
		let cursor = start;
		let fact = "";
		const citations: Marker[] = [];
		for (const marker of sorted) {
			if (marker.start_index >= end) break;
			if (marker.end_index <= start) continue;
			citations.push(marker);
			if (cursor < marker.start_index) fact += text.slice(cursor, marker.start_index);
			cursor = Math.max(cursor, marker.end_index);
		}
		if (citations.length) add(fact + text.slice(cursor, end), citations);
	}
	for (const gap of text.matchAll(/\r?\n(?:[ \t]*\r?\n)+/g)) {
		paragraph(gap.index);
		start = gap.index + gap[0].length;
	}
	paragraph(text.length);
}

export function openAiFindings(scope: FailureScope, response: OpenAI.Responses.Response) {
	if (response.error || response.status === "failed")
		throw failedAnswerError(scope, response.error?.code);
	if (response.status !== "completed") throw answerError(scope, "incomplete", response.status);
	const limit = bounds(scope);
	const items = limit.list(response.output);
	const evidence = new Set<string>();
	const searches = { done: 0, failed: false };
	for (const item of items) {
		if (item.type !== "web_search_call") continue;
		if (item.status === "failed") {
			searches.failed = true;
			continue;
		}
		if (item.status !== "completed") throw answerError(scope, "incomplete", item.status);
		searches.done++;
		if (item.action?.type !== "search" || item.action.sources === undefined) continue;
		for (const source of limit.list(item.action.sources)) {
			if (source.type === "url") evidence.add(source.url);
		}
	}
	// As with Claude, a failed search fails the answer only when no search completed.
	if (searches.failed && !searches.done) throw failedAnswerError(scope, "failed");
	const { add, finish } = collectFindings(scope, evidence);
	for (const item of items) {
		if (item.type !== "message" || item.phase === "commentary") continue;
		if (item.status !== "completed") throw answerError(scope, "incomplete", item.status);
		for (const part of limit.list(item.content)) {
			if (part.type === "refusal") throw answerError(scope, "refused");
			if (part.type !== "output_text") continue;
			const markers = limit.list(part.annotations).filter((c) => c.type === "url_citation");
			paragraphs(limit.text(part.text), markers, add);
		}
	}
	return finish();
}
