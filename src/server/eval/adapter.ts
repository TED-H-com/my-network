import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { AppError } from "../../shared/errors.ts";
import type { LlmSettings } from "../ai/types.ts";
import { createRuntime } from "../bootstrap.ts";
import type { AppContext } from "../context.ts";
import { cardJobKey } from "../domain/card-queue.ts";
import { createCard, extractionOf, loadCardRow } from "../domain/cards.ts";
import { cardJobHandlers } from "../domain/pipeline.ts";
import { readSetting, writeSetting } from "../domain/settings.ts";
import { findActiveJob } from "../jobs/queue.ts";
import type { EvalCase } from "./load.ts";
import type { ReadOutcome } from "./run.ts";

const resultSchema = z.object({
	model: z.string(),
	usage: z.object({ inputTokens: z.number(), outputTokens: z.number() }),
});

/** Run both real jobs exactly once, isolated from the owner's cards, queue and blob store. */
export async function read(
	owner: AppContext,
	settings: LlmSettings,
	item: EvalCase,
	signal: AbortSignal,
): Promise<ReadOutcome> {
	signal.throwIfAborted();
	const dataDir = await mkdtemp(join(tmpdir(), "mynetwork-eval-"));
	try {
		const runtime = await createRuntime(
			{
				...owner.config,
				dataDir,
				backend: "local",
				supabase: null,
				ai: settings,
				faceModels: "off",
				masterKey: null,
			},
			{ now: owner.now, log: owner.log, faces: null },
		);
		try {
			const { ctx } = runtime;
			await writeSetting(
				ctx.db,
				ctx.now().toISOString(),
				"preferences",
				await readSetting(owner.db, "preferences"),
			);
			const card = await createCard(
				ctx,
				{
					front: await readFile(item.front, { signal }),
					...(item.back === null ? {} : { back: await readFile(item.back, { signal }) }),
				},
				"owner",
			);
			// Keep pictures and jobs isolated, but charge the installation that requested the evaluation.
			const handlers = cardJobHandlers(ctx, owner);
			async function run(kind: "prepare" | "read") {
				signal.throwIfAborted();
				const job = await findActiveJob(ctx.db, cardJobKey(kind, card.id, 0));
				const handler =
					job && (kind === "prepare" ? handlers.pictures : handlers.reading)[job.kind];
				if (!job || !handler) throw new AppError("internal", `Missing card.${kind} job`);
				return handler(job.payload, {
					id: job.id,
					kind: job.kind,
					attempt: 1,
					maxAttempts: 1,
					signal,
				});
			}
			await run("prepare");
			const result = resultSchema.parse(await run("read"));
			const extraction = extractionOf(await loadCardRow(ctx.db, card.id));
			if (!extraction) throw new AppError("internal", "The card job produced no reading");
			return { ...result, extraction };
		} finally {
			await runtime.close();
		}
	} finally {
		await rm(dataDir, { recursive: true, force: true });
	}
}
