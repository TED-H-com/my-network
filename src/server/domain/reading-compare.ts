import {
	type ComparisonItem,
	MAX_COMPARE_CARDS,
	type ReadDestination,
	readDestinationSchema,
	sameAiServer,
} from "../../shared/api.ts";
import { bilingual } from "../../shared/bilingual.ts";
import { AppError, badRequest, notFound } from "../../shared/errors.ts";
import {
	type CardDraft,
	cardDraftSchema,
	draftFromExtraction,
	omittedQrCodesSchema,
} from "../../shared/extraction.ts";
import { describeFailure, formatFailure, parseFailure } from "../../shared/failure.ts";
import { newId } from "../../shared/ids.ts";
import type { AppContext } from "../context.ts";
import type { CardTable, Database, Db } from "../db/schema.ts";
import { readTransaction, writeTransaction } from "../db/util.ts";
import { withWork } from "../jobs/maintenance.ts";
import { enqueueJob } from "../jobs/queue.ts";
import type { JobRun } from "../jobs/worker.ts";
import { checkAiQuota, meteredLLM } from "./ai-usage.ts";
import { readPreparedCard } from "./card-reading.ts";
import { assertNotArchived, draftOf, loadCardRow } from "./cards.ts";
import { getPerson } from "./people.ts";
import { readingDifferences } from "./reading-differences.ts";
import { defaultRegion, resolveLlmSettings } from "./settings.ts";

export const COMPARE_JOB = "card.compare";
const lifetime = 86_400_000;
const cutoff = (ctx: AppContext) => new Date(ctx.now().getTime() - lifetime).toISOString();
const key = (comparisonId: string, index: number) => `${COMPARE_JOB}:${comparisonId}:${index}`;

function destinationChanged() {
	return new AppError("conflict", "The AI destination changed.", {
		details: { reason: "destination_changed" },
	});
}

/** An imported card can only reuse the owner's existing grant. Comparing never grants consent. */
function permitted(card: CardTable, destination: ReadDestination) {
	if (card.extraction_status === "not_requested") return false;
	if (card.import_draft_json === null) return true;
	try {
		const approved = readDestinationSchema.parse(
			JSON.parse(card.import_destination_json ?? "null"),
		);
		return sameAiServer(destination, approved);
	} catch {
		return false;
	}
}

export async function queueComparison(ctx: AppContext, cardIds: string[]) {
	// Photo-free restores can retain the row without its bytes. Storage may be remote,
	// so check outside the writer lock and verify the exact reference again inside it.
	const fronts = await ctx.db
		.selectFrom("card_image")
		.select(["card_id", "cropped_sha", "original_sha"])
		.where("card_id", "in", cardIds)
		.where("side", "=", "front")
		.execute();
	const available = new Map<string, string>();
	for (const front of fronts) {
		const sha = front.cropped_sha ?? front.original_sha;
		if (await ctx.blobs.exists(sha)) available.set(front.card_id, sha);
	}
	const comparisonId = newId();
	await writeTransaction(ctx.db, async (tx) => {
		const settings = await resolveLlmSettings({ ...ctx, db: tx });
		if (!settings)
			throw new AppError("not_configured", "Choose an AI provider first", {
				details: { reason: "no_provider" },
			});
		// Validate the adapter without contacting it or persisting credentials.
		meteredLLM(ctx, "card_read", settings);
		const { provider, baseUrl } = settings;
		const destination = readDestinationSchema.parse({ provider, baseUrl });
		const cards: CardTable[] = [];
		for (const id of cardIds) {
			const card = await loadCardRow(tx, id, true);
			assertNotArchived(card);
			if (card.extraction_status === "not_requested")
				throw new AppError("conflict", "This card has no permission for AI reading.", {
					details: { reason: "not_requested" },
				});
			if (!permitted(card, destination)) throw destinationChanged();
			const front = await tx
				.selectFrom("card_image")
				.select(["cropped_sha", "original_sha"])
				.where("card_id", "=", id)
				.where("side", "=", "front")
				.executeTakeFirst();
			if (!front) throw badRequest("A card needs a front image to read", { field: "front" });
			if (!available.has(id)) throw notFound("Front picture");
			if (available.get(id) !== (front.cropped_sha ?? front.original_sha))
				throw new AppError("conflict", "The front picture changed. Try again.");
			cards.push(card);
		}
		await checkAiQuota({ ...ctx, db: tx }, cards.length);
		const at = ctx.now().toISOString();
		for (const [index, card] of cards.entries()) {
			const job = await enqueueJob(tx, at, {
				kind: COMPARE_JOB,
				payload: { cardId: card.id },
				dedupeKey: key(comparisonId, index),
				maxAttempts: 1,
			});
			await tx
				.insertInto("reading_compare")
				.values({
					job_id: job.id,
					card_id: card.id,
					person_id: card.person_id,
					confirmed_at: card.confirmed_at,
					image_rev: card.image_rev,
					destination_json: JSON.stringify(destination),
					reading_json: null,
					failure: null,
				})
				.execute();
		}
	});
	ctx.events.publish({ type: "job" });
	return { comparisonId };
}

type Item = Database["reading_compare"];
const comparisonReadingSchema = cardDraftSchema.extend({ omittedQrCodes: omittedQrCodesSchema });

async function currentCard(db: Db, item: Item) {
	const card = await db
		.selectFrom("card")
		.selectAll()
		.where("id", "=", item.card_id)
		.executeTakeFirst();
	if (
		!card ||
		card.status === "archived" ||
		card.person_id !== item.person_id ||
		card.confirmed_at !== item.confirmed_at ||
		card.image_rev !== item.image_rev
	)
		return null;
	return card;
}

async function pending(ctx: AppContext, db: Db, id: string) {
	const item = await db
		.selectFrom("reading_compare")
		.innerJoin("job", "job.id", "reading_compare.job_id")
		.selectAll("reading_compare")
		.where("job_id", "=", id)
		.where("job.created_at", ">", cutoff(ctx))
		.where("reading_json", "is", null)
		.where("failure", "is", null)
		.executeTakeFirst();
	if (!item) return null;
	const card = await currentCard(db, item);
	const destination = readDestinationSchema.parse(JSON.parse(item.destination_json));
	return card && permitted(card, destination) ? { cardId: item.card_id, destination } : null;
}

/** A comparison gets one metered attempt, including the adapter's normal transport retries.
 * Never return a reading or provider diagnostics to the week-long job history. */
export async function compareReading(ctx: AppContext, run: JobRun) {
	const item = await pending(ctx, ctx.db, run.id);
	if (!item) return;
	const { cardId, destination } = item;
	let reading: string | null = null;
	let failure: string | null = null;
	try {
		const settings = await resolveLlmSettings(ctx);
		if (!settings || !sameAiServer(settings, destination)) throw destinationChanged();
		const result = await readPreparedCard(
			ctx,
			cardId,
			run,
			settings,
			destination,
			async () => (await pending(ctx, ctx.db, run.id)) !== null,
		);
		if (result === "destination_changed") throw destinationChanged();
		if (result === null) return;
		reading = JSON.stringify({
			...draftFromExtraction(result.extraction),
			omittedQrCodes: result.extraction.omittedQrCodes,
		});
	} catch (error) {
		if (run.signal.aborted) throw error;
		const why = describeFailure(error);
		failure = why.details ? formatFailure(why) : (why.reason ?? why.code);
	}
	await writeTransaction(ctx.db, async (tx) => {
		run.signal.throwIfAborted();
		if (!(await pending(ctx, tx, run.id))) return;
		await tx
			.updateTable("reading_compare")
			.set({ reading_json: reading, failure })
			.where("job_id", "=", run.id)
			.execute();
	});
	ctx.events.publish({ type: "card", cardId });
}

async function savedValues(db: Db, card: CardTable) {
	if (!card.person_id) {
		const base = draftOf(card);
		return { saved: base, version: { base } };
	}
	const person = await getPerson(db, card.person_id);
	const linked = person.identities.filter((role) => role.cardIds.includes(card.id));
	const saved: CardDraft = {
		person: { name: person.name, reading: person.reading, nickname: person.nickname },
		identities: linked.map((role) => ({
			identityId: role.id,
			organizationId: role.organization?.id ?? null,
			organization: role.organization?.name ?? bilingual(),
			organizationKind: role.organization?.kind ?? "other",
			department: role.department,
			isPrimary: role.isPrimary,
			historyDecision: null,
			titles: role.titles.filter((title) => title.isCurrent).map((title) => title.title),
			contacts: role.contacts.filter((contact) => contact.status === "active"),
		})),
		sharedContacts: person.contacts.filter((contact) => contact.status === "active"),
		tags: person.tags,
		otherText: [],
		uncertain: [],
	};
	return {
		saved,
		version: {
			personId: person.id,
			baseUpdatedAt: person.updatedAt,
			identityIds: linked.map((role) => role.id),
		},
	};
}

export async function getComparison(ctx: AppContext, comparisonId: string) {
	const result = await readTransaction(ctx.db, async (tx) => {
		const jobs = await tx
			.selectFrom("job")
			.select(["id", "created_at", "status", "payload_json"])
			.where("kind", "=", COMPARE_JOB)
			.where(
				"dedupe_key",
				"in",
				Array.from({ length: MAX_COMPARE_CARDS }, (_, i) => key(comparisonId, i)),
			)
			.orderBy("dedupe_key")
			.execute();
		const createdAt = jobs[0]?.created_at;
		if (!createdAt) throw notFound("Comparison");
		if (createdAt <= cutoff(ctx)) return null;
		const region = await defaultRegion(tx);
		const items: ComparisonItem[] = [];
		for (const job of jobs) {
			const { cardId } = JSON.parse(job.payload_json);
			const item = await tx
				.selectFrom("reading_compare")
				.selectAll()
				.where("job_id", "=", job.id)
				.executeTakeFirst();
			const card = item && (await currentCard(tx, item));
			if (!card || !item || !permitted(card, JSON.parse(item.destination_json))) {
				items.push({ cardId, status: "stale" });
				continue;
			}
			const { saved, version } = await savedValues(tx, card);
			if (item.reading_json !== null) {
				const read = comparisonReadingSchema.parse(JSON.parse(item.reading_json));
				items.push({
					cardId,
					...version,
					status: "done",
					differences: readingDifferences(saved, read, region),
					uncertain: read.uncertain,
					omittedQrCodes: read.omittedQrCodes,
				});
			} else if (item.failure || job.status === "failed" || job.status === "done") {
				const details = parseFailure(item.failure ?? "")?.details;
				items.push({
					cardId,
					...version,
					status: "failed",
					...(details ? { reason: "too_long", details } : { reason: item.failure ?? "internal" }),
				});
			} else items.push({ cardId, ...version, status: job.status });
		}
		return { createdAt, items };
	});
	if (result) return result;
	await pruneComparisons(ctx);
	throw notFound("Comparison");
}

/** Deleting the job also deletes its private reading. The clock runs from POST, even across restarts. */
export async function pruneComparisons(ctx: AppContext, transaction = writeTransaction) {
	const before = cutoff(ctx);
	await transaction(ctx.db, (tx) =>
		tx
			.deleteFrom("job")
			.where("kind", "=", COMPARE_JOB)
			.where("created_at", "<=", before)
			.execute(),
	);
}

/** One timer per worker, including after restart. New requests cannot expire for a day,
 * so a half-day rescan also catches requests queued by another process. */
export function watchComparisonExpiry(ctx: AppContext) {
	let timer: NodeJS.Timeout | undefined;
	let stopped = false;
	let checking: Promise<void>;
	async function check() {
		let wait = lifetime / 2;
		try {
			const first = await ctx.db
				.selectFrom("job")
				.select("created_at")
				.where("kind", "=", COMPARE_JOB)
				.orderBy("created_at")
				.limit(1)
				.executeTakeFirst();
			if (first) {
				wait = Math.min(wait, Date.parse(first.created_at) + lifetime - ctx.now().getTime());
				if (wait <= 0) {
					await withWork(ctx.db, "expiry", () => pruneComparisons(ctx));
					wait = 0;
				}
			}
		} catch (error) {
			ctx.log.warn("could not expire temporary readings", { error });
			wait = 60_000;
		}
		if (!stopped)
			timer = setTimeout(() => {
				checking = check();
			}, wait).unref();
	}
	checking = check();
	return async () => {
		stopped = true;
		clearTimeout(timer);
		await checking;
	};
}
