import {
	type AskRequest,
	type AskResult,
	MAX_PEOPLE_QUERY_LENGTH,
	type PeopleQuery,
	peopleQuerySchema,
} from "../../shared/api.ts";
import { matchKey } from "../../shared/bilingual.ts";
import { AppError, badRequest } from "../../shared/errors.ts";
import { localDate } from "../../shared/ids.ts";
import type { LlmSettings, StructuredLLM } from "../ai/types.ts";
import {
	checkGroupCount,
	checkTagCount,
	narrows,
	type QuestionReading,
	readQuestion,
} from "../assist/question.ts";
import type { AppContext } from "../context.ts";
import { meteredLLM } from "./ai-usage.ts";
import { listPeople } from "./people.ts";
import { readSetting, resolveLlmSettings } from "./settings.ts";
import { listTags } from "./tags.ts";

/** A question is one short answer; a provider that takes longer than this is not going to help. */
const ASK_TIMEOUT_MS = 30_000;

export interface AskOptions {
	/** Used instead of the configured provider. */
	llm?: StructuredLLM;
	signal?: AbortSignal;
}

interface KnownTag {
	id: string;
	name: string;
}

/**
 * The list query that selects what a reading describes. A tag is filtered by only when its name
 * means one tag; a name that several tags share is searched as a word, which finds them all.
 */
export function queryFromReading(
	reading: QuestionReading,
	tags: readonly KnownTag[],
	limit: number,
): PeopleQuery {
	const idsByName = new Map<string, string[]>();
	for (const tag of tags) {
		const key = matchKey(tag.name);
		idsByName.set(key, [...(idsByName.get(key) ?? []), tag.id]);
	}
	const tagIds: string[] = [];
	const any = reading.keywords.map((group) => [...group]);
	for (const name of reading.tags) {
		const key = matchKey(name);
		const ids = idsByName.get(key) ?? [];
		const [only] = ids;
		if (ids.length === 1 && only !== undefined) tagIds.push(only);
		else if (!any.some((group) => group.length === 1 && matchKey(group[0] ?? "") === key))
			any.push([name]);
	}
	// Ambiguous tag names also need space in the list of keyword groups.
	checkGroupCount(any.length);
	checkTagCount(tagIds.length);
	return peopleQuerySchema.parse({
		any,
		tagIds,
		orgKinds: reading.organizationKinds,
		followup: reading.followup,
		face: reading.face,
		sort: reading.sort,
		limit,
		...(reading.receivedFrom === null ? {} : { receivedFrom: reading.receivedFrom }),
		...(reading.receivedTo === null ? {} : { receivedTo: reading.receivedTo }),
		...(reading.contactedFrom === null ? {} : { contactedFrom: reading.contactedFrom }),
		...(reading.contactedTo === null ? {} : { contactedTo: reading.contactedTo }),
		...(reading.notContactedSince === null ? {} : { notContactedSince: reading.notContactedSince }),
	});
}

/**
 * Finds people from a question in the owner's own words.
 *
 * The provider is sent the question, today's date and the names of the owner's tags. It is never
 * sent anything about a contact: it answers with filters, and the list runs them here. Without a
 * provider this is refused; the keyword search needs none.
 */
export async function askPeople(
	ctx: AppContext,
	request: AskRequest,
	options: AskOptions = {},
): Promise<AskResult> {
	let source: StructuredLLM | LlmSettings | undefined = options.llm;
	if (source === undefined) {
		const settings = await resolveLlmSettings(ctx);
		if (settings === null) {
			throw new AppError(
				"not_configured",
				"Asking in your own words needs an AI provider. Keyword search works without one.",
				{ details: { feature: "ask" } },
			);
		}
		source = { ...settings, timeoutMs: ASK_TIMEOUT_MS, maxRetries: 1 };
	}

	const tags = await listTags(ctx.db);
	const { language } = await readSetting(ctx.db, "preferences");
	const { reading, model, usage } = await readQuestion(meteredLLM(ctx, "search", source), {
		question: request.question,
		today: localDate(ctx.config.timeZone, ctx.now()),
		// Most used first: when there are more tags than are sent, the common ones are.
		tags: [...tags].sort((a, b) => b.personCount - a.personCount).map((tag) => tag.name),
		language,
		...(options.signal === undefined ? {} : { signal: options.signal }),
	});

	// Not read as a search and nothing to filter by: the words of the question themselves are the
	// best search there is. A search that selects nothing ("everyone, newest first") lists everyone.
	const fallback = !reading.isSearch && !narrows(reading);
	if (fallback && request.question.length > MAX_PEOPLE_QUERY_LENGTH) {
		throw badRequest(
			`The question has more than about ${MAX_PEOPLE_QUERY_LENGTH} characters and cannot be searched as keywords. Ask a shorter question.`,
			{ reason: "ask_fallback_length", limit: MAX_PEOPLE_QUERY_LENGTH },
		);
	}
	const query = fallback
		? peopleQuerySchema.parse({ q: request.question, limit: request.limit })
		: queryFromReading(reading, tags, request.limit);
	const people = await listPeople(ctx, query);
	ctx.log.info("a question was turned into a search", {
		model,
		inputTokens: usage.inputTokens,
		outputTokens: usage.outputTokens,
		fallback,
		found: people.total,
	});
	return { query, understood: reading.understood, fallback, people };
}
