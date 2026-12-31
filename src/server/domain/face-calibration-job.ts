import { type CalibrationJob, calibrationJobSchema } from "../../shared/api.ts";
import { AppError } from "../../shared/errors.ts";
import type { AppContext } from "../context.ts";
import { writeTransaction } from "../db/util.ts";
import { enqueueJob, getJob } from "../jobs/queue.ts";
import type { JobRun } from "../jobs/worker.ts";
import { calibrateFaces } from "./face-calibration.ts";

export const CALIBRATION_JOB = "face.calibrate";

export async function queueCalibration(ctx: AppContext) {
	const model = ctx.faces?.model;
	if (!model) throw new AppError("not_configured", "Face models are not ready");
	const { id } = await writeTransaction(ctx.db, (tx) =>
		enqueueJob(tx, ctx.now().toISOString(), {
			kind: CALIBRATION_JOB,
			dedupeKey: CALIBRATION_JOB,
			payload: model,
			maxAttempts: 1,
		}),
	);
	ctx.events.publish({ type: "job" });
	return calibrationStatus(ctx, id);
}

export async function calibrationStatus(ctx: AppContext, id: string): Promise<CalibrationJob> {
	const job = await getJob(ctx.db, id);
	if (job.kind !== CALIBRATION_JOB) throw new AppError("not_found", "Calibration not found");
	const status = job.status === "done" && job.result === "cancelled" ? "cancelled" : job.status;
	return calibrationJobSchema.parse({
		id,
		status,
		progress: status === "done" ? 1 : typeof job.result === "number" ? job.result : 0,
		report: status === "done" ? job.result : null,
	});
}

/** Release the claim atomically. A late progress update or completion cannot overwrite cancellation. */
export async function cancelCalibration(ctx: AppContext, id: string) {
	const at = ctx.now().toISOString();
	await ctx.db
		.updateTable("job")
		.set({
			status: "done",
			result_json: JSON.stringify("cancelled"),
			finished_at: at,
			updated_at: at,
			locked_by: null,
			locked_until: null,
		})
		.where("kind", "=", CALIBRATION_JOB)
		.where("id", "=", id)
		.where("status", "in", ["queued", "running"])
		.execute();
	return calibrationStatus(ctx, id);
}

export async function runCalibration(ctx: AppContext, model: unknown, run: JobRun) {
	if (!ctx.faces || model !== ctx.faces.model) throw new AppError("conflict", "Face model changed");
	let lastWrite = -Infinity;
	return calibrateFaces(ctx.db, model, {
		async progress(fraction) {
			run.signal.throwIfAborted();
			if (performance.now() - lastWrite < 150) return;
			lastWrite = performance.now();
			const result = await ctx.db
				.updateTable("job")
				.set({ result_json: JSON.stringify(fraction), updated_at: ctx.now().toISOString() })
				.where("id", "=", run.id)
				.where("status", "=", "running")
				.where("attempts", "=", run.attempt)
				.executeTakeFirst();
			if (Number(result.numUpdatedRows) === 0)
				throw new AppError("conflict", "Calibration cancelled");
		},
	});
}
