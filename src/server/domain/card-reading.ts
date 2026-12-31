import { type ReadDestination, sameAiServer } from "../../shared/api.ts";
import type { CardSide } from "../../shared/vocab.ts";
import type { LlmImage, LlmSettings } from "../ai/types.ts";
import type { AppContext } from "../context.ts";
import type { CardImageTable, Queryable } from "../db/schema.ts";
import { hasQrFacts } from "../extract/qr.ts";
import { readCard } from "../extract/read.ts";
import { toModelImage } from "../imaging/normalize.ts";
import type { JobRun } from "../jobs/worker.ts";
import { meteredLLM } from "./ai-usage.ts";
import { cardQrFacts } from "./cards.ts";
import { getAiSettingsView, readSetting } from "./settings.ts";

/** A reading may think and look at two photos; the default of one minute is too short for that. */
const READ_TIMEOUT_MS = 120_000;

const SIDE_ORDER: Record<CardSide, number> = { front: 0, back: 1 };

export async function sidesOf(db: Queryable, cardId: string): Promise<CardImageTable[]> {
	const rows = await db
		.selectFrom("card_image")
		.selectAll()
		.where("card_id", "=", cardId)
		.execute();
	return rows.sort((a, b) => SIDE_ORDER[a.side] - SIDE_ORDER[b.side]);
}

/** All paid card reads use the same stored pictures, decoded facts, language and dispatch checks. */
export async function readPreparedCard(
	ctx: AppContext,
	cardId: string,
	run: JobRun,
	settings: LlmSettings,
	destination: ReadDestination | undefined,
	current: () => Promise<boolean>,
	evalOwner?: AppContext,
) {
	const images: LlmImage[] = [];
	for (const side of await sidesOf(ctx.db, cardId)) {
		const picture = await ctx.blobs.get(side.cropped_sha ?? side.original_sha);
		images.push({ mime: "image/jpeg", bytes: (await toModelImage(picture)).bytes });
	}
	const { facts: qr, omittedQrCodes } = await cardQrFacts(ctx.db, cardId);
	const { language } = await readSetting(ctx.db, "preferences");
	const llm = meteredLLM(evalOwner ?? ctx, evalOwner ? "eval" : "card_read", {
		...settings,
		timeoutMs: READ_TIMEOUT_MS,
	});
	// Watch before the last check so a change during that query cannot slip past the listener.
	const stale = new AbortController();
	const signal = AbortSignal.any([run.signal, stale.signal]);
	let checking = false;
	let again = false;

	async function check(phase: "before" | "during") {
		checking = true;
		do {
			again = false;
			try {
				if (!(await current())) stale.abort();
			} catch (error) {
				// Only start a call we know we can use. Once started, the final write also checks.
				if (phase === "before") throw error;
				ctx.log.warn("could not check a card during reading", { cardId, error });
			}
		} while (again && !signal.aborted);
		checking = false;
	}

	const unsubscribe = ctx.events.subscribe((event) => {
		if (event.type !== "card" || event.cardId !== cardId || signal.aborted) return;
		if (checking) again = true;
		else void check("during");
	});
	try {
		await check("before");
		signal.throwIfAborted();
		// Settings can change while images load. Dispatch only through the already pinned adapter.
		if (destination && !sameAiServer(await getAiSettingsView(ctx), destination))
			return "destination_changed" as const;
		const result = await readCard(llm, {
			images,
			language,
			...(hasQrFacts(qr) ? { qr } : {}),
			signal,
		});
		return {
			...result,
			extraction: { ...result.extraction, ...(omittedQrCodes.length > 0 && { omittedQrCodes }) },
		};
	} catch (error) {
		if (stale.signal.aborted && !run.signal.aborted) return null;
		throw error;
	} finally {
		unsubscribe();
		again = false;
	}
}
