import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { calibrationPerson } from "../../../test/helpers/calibration.ts";
import { runDuplicateScan } from "../../../test/helpers/duplicate-scan.ts";
import { embedding, insertFace, ScriptedFaceEngine } from "../../../test/helpers/faces.ts";
import { createTestRuntime, type TestRuntime } from "../../../test/helpers/runtime.ts";
import { Hold, readsTable } from "../../../test/helpers/staging.ts";
import type { ServerEvent } from "../../shared/api.ts";
import { newId } from "../../shared/ids.ts";
import type { AppContext } from "../context.ts";
import { chunk } from "../db/util.ts";
import { getJob } from "../jobs/queue.ts";
import { cancelDuplicateScan, getDuplicateScan, startDuplicateScan } from "./duplicate-scan.ts";
import { calibrationStatus, queueCalibration } from "./face-calibration-job.ts";
import { listUnmatchedFaces } from "./face-status.ts";
import { createCardWork } from "./pipeline.ts";

let runtime: TestRuntime;
let ctx: AppContext;
let engine: ScriptedFaceEngine;
beforeEach(async () => {
	engine = new ScriptedFaceEngine();
	runtime = await createTestRuntime(
		{},
		{ faces: engine, now: () => new Date("2026-12-26T12:00:00Z") },
	);
	ctx = runtime.ctx;
});
afterEach(async () => runtime.dispose());

it("shows no unmatched faces and refuses to queue calibration without a model", async () => {
	const personId = await calibrationPerson(ctx, "王大明");
	const faceId = await insertFace(ctx, embedding({ 0: 1 }), { personId, model: "previous" });
	expect(await listUnmatchedFaces(ctx)).toMatchObject([{ personId, faceId }]);
	const disabled = { ...ctx, faces: null };
	expect(await listUnmatchedFaces(disabled)).toEqual([]);
	await expect(queueCalibration(disabled)).rejects.toMatchObject({
		code: "not_configured",
		message: "Face models are not ready",
	});
	expect(await ctx.db.selectFrom("job").select("id").execute()).toEqual([]);
});

it("rejects a scan id as a calibration and a calibration id as a scan", async () => {
	const scan = await startDuplicateScan(ctx);
	const calibration = await queueCalibration(ctx);
	await expect(calibrationStatus(ctx, scan.id)).rejects.toMatchObject({
		code: "not_found",
		message: "Calibration not found",
	});
	await expect(getDuplicateScan(ctx.db, calibration.id)).rejects.toMatchObject({
		code: "not_found",
		message: "Duplicate scan not found",
	});
});

it("fails a queued calibration when the installed model changes before pickup", async () => {
	const { id } = await queueCalibration(ctx);
	engine.model = "replacement";
	const work = createCardWork(ctx);
	try {
		await work.idle();
		expect(await getJob(ctx.db, id)).toMatchObject({
			status: "failed",
			attempts: 1,
			lastError: "Face model changed",
			result: null,
		});
		expect(await calibrationStatus(ctx, id)).toEqual({
			id,
			status: "failed",
			progress: 0,
			report: null,
		});
	} finally {
		await work.stop();
	}
});

it("keeps the first calibration checkpoint when a second arrives within 150 ms, then publishes the full report", async () => {
	const personId = await calibrationPerson(ctx, "王大明");
	await insertFace(ctx, embedding({ 0: 1 }), { personId });
	const first = await ctx.db.selectFrom("face").selectAll().executeTakeFirstOrThrow();
	// 300 faces make 44,850 pairs and two yields, at 16,384 and 32,768.
	for (const batch of chunk(Array.from({ length: 299 }, () => ({ ...first, id: newId() })))) {
		await ctx.db.insertInto("face").values(batch).execute();
	}
	const { id } = await queueCalibration(ctx);
	// The final settings read comes after both yields and before completion replaces progress.
	const hold = new Hold(readsTable("setting"));
	const work = createCardWork({ ...ctx, db: ctx.db.withPlugin(hold) });
	let elapsed = 0;
	using clock = vi.spyOn(performance, "now");
	clock.mockImplementation(() => (elapsed += 16));
	const done = work.idle();
	try {
		await hold.reached;
		expect(await calibrationStatus(ctx, id)).toEqual({
			id,
			status: "running",
			progress: 16384 / 44850,
			report: null,
		});
		hold.release();
		await done;
		expect(await calibrationStatus(ctx, id)).toMatchObject({
			status: "done",
			progress: 1,
			report: { same: { count: 44850 }, differentTotal: 0 },
		});
	} finally {
		hold.release();
		await done;
		await work.stop();
	}
});

it("counts a lone contact as scanned without opening any pair questions", async () => {
	await calibrationPerson(ctx, "王大明");
	expect(await runDuplicateScan(ctx)).toMatchObject({
		state: "done",
		scanned: 1,
		total: 1,
		opened: 0,
	});
	expect(await ctx.db.selectFrom("review_item").selectAll().execute()).toEqual([]);
});

it("publishes no running scan after cancellation during the initial contact read", async () => {
	await calibrationPerson(ctx, "王大明");
	const { id } = await startDuplicateScan(ctx);
	const events: ServerEvent[] = [];
	const unsubscribe = ctx.events.subscribe((event) => {
		if (event.type === "duplicateScan") events.push(event);
	});
	const hold = new Hold(readsTable("person"));
	const work = createCardWork({ ...ctx, db: ctx.db.withPlugin(hold) });
	const done = work.idle();
	try {
		await hold.reached;
		const cancelled = await cancelDuplicateScan(ctx, id);
		hold.release();
		await done;
		expect(cancelled).toMatchObject({ state: "cancelled", scanned: 0, total: 0, opened: 0 });
		expect(await getDuplicateScan(ctx.db, id)).toEqual(cancelled);
		expect(events).toEqual([{ type: "duplicateScan", ...cancelled }]);
	} finally {
		hold.release();
		await done;
		await work.stop();
		unsubscribe();
	}
});
