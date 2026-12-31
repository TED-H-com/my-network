import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type {
	TagSuggestionOutcome,
	TagSuggestionStatus,
	TagSuggestQueued,
} from "../../shared/api.ts";
import { type Bilingual, bilingual, matchKey } from "../../shared/bilingual.ts";
import { AppError } from "../../shared/errors.ts";
import type { ExtractedTag } from "../../shared/extraction.ts";
import type { Contact, PersonDetail } from "../../shared/model.ts";
import { reviewSubject } from "../../shared/review.ts";
import type { LlmSettings, StructuredLLM } from "../ai/types.ts";
import { profileLines, suggestTags, type TagProfile } from "../assist/tags.ts";
import type { AppContext } from "../context.ts";
import type { Queryable } from "../db/schema.ts";
import { inChunks, writeTransaction } from "../db/util.ts";
import { enqueueJob, toJob } from "../jobs/queue.ts";
import type { JobHandler, JobRun } from "../jobs/worker.ts";
import { checkAiQuota, meteredLLM } from "./ai-usage.ts";
import { draftOf } from "./cards.ts";
import { currentPersonId } from "./merge.ts";
import { getPerson } from "./people.ts";
import { loadPersonDetails } from "./people-read.ts";
import { askReviewItem, closeReviewItems, closeReviewRow } from "./review.ts";
import { readSetting, resolveLlmSettings } from "./settings.ts";
import { listTags } from "./tags.ts";

/**
 * Tags for people already stored, suggested by the AI provider and put to the owner.
 *
 * A card that was read by the AI comes with suggestions of its own. This is for everyone else:
 * people typed in by hand, imported from a file, or whose roles have changed since. It only ever
 * runs when the owner asks, because each person is one request to the provider, and it only ever
 * asks: what comes back is a question in the review list, never a tag on a person.
 */

export const TAG_JOBS = { suggest: "tags.suggest" } as const;

const tagJobPayloadSchema = z.object({ personId: z.string() });
export type TagJobPayload = z.infer<typeof tagJobPayloadSchema>;

export const tagJobKey = (personId: string): string => `${TAG_JOBS.suggest}:${personId}`;

/** A few lines in, a few words out: a provider that takes longer than this is not answering. */
const SUGGEST_TIMEOUT_MS = 45_000;
/** Cards whose other printed text is passed on. Older ones add little to what these say. */
const MAX_CARDS = 20;
/** Failures listed for the owner. All of them are counted. */
const MAX_FAILURES_SHOWN = 50;

/**
 * What is said about a person when tags are asked for: the roles they hold, where those are, and
 * what else their cards print. Of someone who holds no role any more, the roles they left.
 *
 * Left out on purpose: who they are and how to reach them, every note, and any address that was
 * neither printed on a card nor filed under a role, since that may be where they live.
 */
export async function tagProfileOf(db: Queryable, person: PersonDetail): Promise<TagProfile> {
	const held = person.identities.filter((identity) => identity.isCurrent);
	const shown = held.length > 0 ? held : person.identities;

	const addresses: Bilingual[] = [];
	const add = (contact: Contact): void => {
		if (contact.kind !== "address" || contact.status !== "active") return;
		addresses.push(bilingual(contact.value, contact.valueLatin));
	};
	for (const identity of shown) identity.contacts.forEach(add);
	for (const contact of person.contacts) if (contact.sourceCardId !== null) add(contact);

	const cardIds = [...new Set(shown.flatMap((identity) => identity.cardIds))].slice(0, MAX_CARDS);
	const cards =
		cardIds.length === 0
			? []
			: await db
					.selectFrom("card")
					.select(["id", "draft_json"])
					.where("id", "in", cardIds)
					.where("status", "=", "confirmed")
					.where("extraction_status", "!=", "not_requested")
					.execute();
	const drafts = new Map(cards.map((card) => [card.id, draftOf(card)]));

	return {
		roles: shown.map((identity) => ({
			organization: identity.organization?.name ?? bilingual(),
			organizationKind: identity.organization?.kind ?? null,
			department: identity.department,
			// Of a role still held, the titles still held. Of one that was left, all it had.
			titles: identity.titles
				.filter((title) => !identity.isCurrent || title.isCurrent)
				.map((title) => title.title),
			current: identity.isCurrent,
		})),
		addresses,
		otherText: cardIds.flatMap((id) => drafts.get(id)?.otherText ?? []),
	};
}

export interface SuggestOptions {
	/** Used instead of the configured provider. */
	llm?: StructuredLLM;
	signal?: AbortSignal;
}

function needsProvider(): AppError {
	return new AppError(
		"not_configured",
		"Suggesting tags needs an AI provider. Tags can be added by hand without one.",
		{ details: { feature: "tag_suggestions" } },
	);
}

/**
 * Asks the provider which tags one person's work suggests, and puts them to the owner as one
 * question. Asking again replaces what the question said; an answer with nothing in it takes the
 * question away. No tag is ever added here.
 */
export async function suggestTagsForPerson(
	ctx: AppContext,
	personId: string,
	options: SuggestOptions = {},
): Promise<TagSuggestionOutcome> {
	const person = await getPerson(ctx.db, personId);
	if (person.status !== "active") {
		throw new AppError("conflict", "This person is archived. Restore them to ask for tags.");
	}
	let source: StructuredLLM | LlmSettings | undefined = options.llm;
	if (source === undefined) {
		const settings = await resolveLlmSettings(ctx);
		if (settings === null) throw needsProvider();
		source = { ...settings, timeoutMs: SUGGEST_TIMEOUT_MS, maxRetries: 1 };
	}

	const vocabulary = await listTags(ctx.db);
	const { language } = await readSetting(ctx.db, "preferences");
	const profile = await tagProfileOf(ctx.db, person);
	const {
		tags: suggested,
		model,
		usage,
	} = await suggestTags(meteredLLM(ctx, "tags", source), {
		profile,
		// Most used first: when there are more tags than are sent, the common ones are.
		vocabulary: [...vocabulary].sort((a, b) => b.personCount - a.personCount),
		carried: person.tags,
		language,
		...(options.signal === undefined ? {} : { signal: options.signal }),
	});

	const at = ctx.now().toISOString();
	const subjectKey = reviewSubject.tagSuggestion(person.id);
	const outcome = await writeTransaction(ctx.db, async (tx) => {
		// After an undo, the queued person can belong elsewhere. Even a request
		// for the keeper can have included work details of a now-deleted person.
		const [stored] = await loadPersonDetails(tx, [person.id]);
		if (
			stored?.status !== "active" ||
			(personId !== person.id && (await currentPersonId(tx, personId)) !== person.id) ||
			!isDeepStrictEqual(profileLines(profile), profileLines(await tagProfileOf(tx, stored)))
		) {
			return { reviewItemId: null, tags: [] as ExtractedTag[], changed: false };
		}
		// The owner may have given a suggested tag while waiting.
		const carried = new Set(stored.tags.map((tag) => matchKey(tag.name)));
		const tags = suggested.filter((tag) => !carried.has(matchKey(tag.name)));

		if (tags.length === 0) {
			const closed = await closeReviewItems(
				tx,
				at,
				{ personId: person.id, kind: "tag_suggestion" },
				"dismissed",
				{ reason: "nothing_to_suggest" },
			);
			return { reviewItemId: null, tags, changed: closed > 0 };
		}
		const { id } = await askReviewItem(
			tx,
			at,
			{ kind: "tag_suggestion", subjectKey, personId: person.id, payload: { tags } },
			{ reopen: true },
		);
		// One question per person. A question that came over with a merged record is about
		// roles this answer has looked at too.
		const older = await tx
			.selectFrom("review_item")
			.selectAll()
			.where("person_id", "=", person.id)
			.where("kind", "=", "tag_suggestion")
			.where("status", "=", "open")
			.where("subject_key", "!=", subjectKey)
			.execute();
		for (const row of older)
			await closeReviewRow(tx, at, row, "dismissed", {
				reason: "superseded",
			});
		return { reviewItemId: id, tags, changed: true };
	});

	if (outcome.changed) ctx.events.publish({ type: "review" });
	ctx.log.info("tags were suggested for a person", {
		personId: person.id,
		model,
		inputTokens: usage.inputTokens,
		outputTokens: usage.outputTokens,
		suggested: outcome.tags.length,
	});
	return { personId: person.id, reviewItemId: outcome.reviewItemId, tags: outcome.tags };
}

export async function requireTagProvider(ctx: AppContext) {
	if ((await resolveLlmSettings(ctx)) === null) throw needsProvider();
}

/**
 * Queues the same question for many people, to be worked through in the background. Refused
 * without a provider, so that nobody waits for suggestions that cannot come. Someone already
 * waiting is not queued twice.
 */
export async function queueTagSuggestions(
	ctx: AppContext,
	personIds: readonly string[],
): Promise<TagSuggestQueued> {
	await requireTagProvider(ctx);
	const ids = [...new Set(personIds)];
	const result = await writeTransaction(ctx.db, async (tx) => {
		const people = await inChunks(ids, (part) =>
			tx.selectFrom("person").select(["id", "status"]).where("id", "in", part).execute(),
		);
		if (people.length !== ids.length) throw new AppError("not_found", "Person not found");
		const active = new Set(
			people.filter((person) => person.status === "active").map((person) => person.id),
		);

		const at = ctx.now().toISOString();
		if (active.size) await checkAiQuota({ ...ctx, db: tx });
		const result: TagSuggestQueued = {
			queued: 0,
			alreadyQueued: 0,
			skipped: ids.length - active.size,
		};
		for (const personId of ids) {
			if (!active.has(personId)) continue;
			const { created } = await enqueueJob(tx, at, {
				kind: TAG_JOBS.suggest,
				payload: { personId } satisfies TagJobPayload,
				dedupeKey: tagJobKey(personId),
			});
			if (created) result.queued += 1;
			else result.alreadyQueued += 1;
		}
		return result;
	});
	if (result.queued > 0) ctx.events.publish({ type: "job" });
	return result;
}

/**
 * Where the suggestions asked for in the background stand: how many people are still waiting,
 * and for whom the last request was given up and why. A person erased, archived or merged since
 * is no longer reported.
 */
export async function tagSuggestionStatus(db: Queryable): Promise<TagSuggestionStatus> {
	const jobs = await db
		.selectFrom("job")
		.selectAll()
		.where("kind", "=", TAG_JOBS.suggest)
		.orderBy("id", "desc")
		.execute();
	// Newest first, so the first job met for a person is where that person stands.
	const seen = new Set<string>();
	let waiting = 0;
	const failures: TagSuggestionStatus["failed"] = [];
	for (const job of jobs.map(toJob)) {
		const payload = tagJobPayloadSchema.safeParse(job.payload);
		if (!payload.success || seen.has(payload.data.personId)) continue;
		seen.add(payload.data.personId);
		if (job.status === "queued" || job.status === "running") waiting += 1;
		else if (job.status === "failed") {
			failures.push({
				personId: payload.data.personId,
				error: job.lastError,
				at: job.finishedAt ?? job.updatedAt,
			});
		}
	}
	const active = new Set(
		(
			await inChunks(
				failures.map((failure) => failure.personId),
				(part) =>
					db
						.selectFrom("person")
						.select("id")
						.where("id", "in", part)
						.where("status", "=", "active")
						.execute(),
			)
		).map((row) => row.id),
	);
	const failed = failures.filter((failure) => active.has(failure.personId));
	return { waiting, failedCount: failed.length, failed: failed.slice(0, MAX_FAILURES_SHOWN) };
}

/** Forgets the requests that were given up, once the owner has seen them. Returns how many. */
export async function clearFailedTagSuggestions(db: Queryable): Promise<number> {
	const result = await db
		.deleteFrom("job")
		.where("kind", "=", TAG_JOBS.suggest)
		.where("status", "=", "failed")
		.executeTakeFirst();
	return Number(result.numDeletedRows);
}

async function suggestJob(ctx: AppContext, payload: unknown, run: JobRun): Promise<unknown> {
	const { personId } = tagJobPayloadSchema.parse(payload);
	try {
		const outcome = await suggestTagsForPerson(ctx, personId, { signal: run.signal });
		// The resolved target may differ from the queued person after a merge.
		// Completion needs only the count and can race a later undo and deletion.
		return { suggested: outcome.tags.length };
	} catch (error) {
		// Someone erased or archived while they waited leaves nothing to do, and nothing to report.
		if (!run.signal.aborted && error instanceof AppError) {
			if (error.code === "not_found") return { skipped: "person_gone" };
			if (error.code === "conflict") return { skipped: "person_archived" };
		}
		throw error;
	}
}

export function tagJobHandlers(ctx: AppContext): Record<string, JobHandler> {
	return { [TAG_JOBS.suggest]: (payload, run) => suggestJob(ctx, payload, run) };
}
