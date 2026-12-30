import type Anthropic from "@anthropic-ai/sdk";
import type OpenAI from "openai";
import { answerError, type FailureScope, failedAnswerError } from "./errors.ts";
import type { Finding } from "./types.ts";

type Citation = { url: string; title: string | null };

// Fail closed on an oversized envelope. In particular, never stop scanning early
// and mistake an omitted search source list for permission to trust a citation.
function bounds(scope: FailureScope) {
	let entries = 512;
	let characters = 65536;
	return {
		list<T>(items: T[]) {
			if (!Array.isArray(items) || items.length > entries) throw answerError(scope, "incomplete");
			entries -= items.length;
			return items;
		},
		text(value: string) {
			if (typeof value !== "string" || value.length > characters)
				throw answerError(scope, "incomplete");
			characters -= value.length;
			return value;
		},
	};
}

function addFinding(
	findings: Finding[],
	text: string,
	citations: Citation[],
	evidence: Set<string> | null,
) {
	const fact = text.trim();
	if (findings.length >= 12 || !fact || fact.length > 1000 || fact.includes("\0")) return;
	const sources: Finding["sources"] = [];
	for (const { url, title } of citations) {
		if (
			typeof url !== "string" ||
			url.length > 2048 ||
			!/^https:\/\//i.test(url) ||
			/[\s\\]/.test(url) ||
			url.includes("\0") ||
			!URL.canParse(url)
		)
			continue;
		const parsed = new URL(url);
		if (parsed.username || parsed.password || (evidence !== null && !evidence.has(url))) continue;
		if (sources.some((source) => source.url === url)) continue;
		sources.push({
			url,
			title:
				typeof title === "string" && title.length <= 2048 && !title.includes("\0") ? title : "",
		});
		if (sources.length === 5) break;
	}
	if (sources.length) findings.push({ text: fact, sources });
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
			searches.error ??= block.content.error_code;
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
	const findings: Finding[] = [];
	for (const block of blocks) {
		if (block.type !== "text") continue;
		const citations = limit
			.list(block.citations ?? [])
			.filter((c) => c.type === "web_search_result_location");
		addFinding(findings, limit.text(block.text), citations, evidence);
	}
	return findings;
}

type Marker = OpenAI.Responses.ResponseOutputText.URLCitation;

function paragraphs(
	text: string,
	markers: Marker[],
	findings: Finding[],
	evidence: Set<string> | null,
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
		if (citations.length) addFinding(findings, fact + text.slice(cursor, end), citations, evidence);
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
	let evidence: Set<string> | null = null;
	const searches = { done: 0, failed: false };
	for (const item of items) {
		if (item.type !== "web_search_call") continue;
		if (item.status === "failed") {
			searches.failed = true;
			continue;
		}
		if (item.status !== "completed") throw answerError(scope, "incomplete", item.status);
		searches.done++;
		if (item.action.type !== "search" || item.action.sources === undefined) continue;
		evidence ??= new Set();
		for (const source of limit.list(item.action.sources)) {
			if (source.type === "url") evidence.add(source.url);
		}
	}
	// As with Claude, a failed search fails the answer only when no search completed.
	if (searches.failed && !searches.done) throw failedAnswerError(scope, "failed");
	const findings: Finding[] = [];
	for (const item of items) {
		if (item.type !== "message" || item.phase === "commentary") continue;
		if (item.status !== "completed") throw answerError(scope, "incomplete", item.status);
		for (const part of limit.list(item.content)) {
			if (part.type === "refusal") throw answerError(scope, "refused");
			if (part.type !== "output_text") continue;
			const markers = limit.list(part.annotations).filter((c) => c.type === "url_citation");
			paragraphs(limit.text(part.text), markers, findings, evidence);
		}
	}
	return findings;
}
