import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { calibrationPerson, seedCalibration } from "../../../test/helpers/calibration.ts";
import {
	embedding,
	insertFace,
	ScriptedFaceEngine,
	TEST_FACE_MODEL,
} from "../../../test/helpers/faces.ts";
import { createTestRuntime, type TestRuntime } from "../../../test/helpers/runtime.ts";
import { Hold, writesColumn } from "../../../test/helpers/staging.ts";
import { newId } from "../../shared/ids.ts";
import type { AppContext } from "../context.ts";
import { chunk } from "../db/util.ts";
import { calibrateFaces } from "./face-calibration.ts";
import { calibrationStatus, cancelCalibration, queueCalibration } from "./face-calibration-job.ts";
import { embeddingToBytes } from "./faces.ts";
import { archivePerson } from "./lifecycle.ts";
import { mergePeople } from "./merge.ts";
import { createCardWork } from "./pipeline.ts";
import { readSetting } from "./settings.ts";

let runtime: TestRuntime;
let ctx: AppContext;
beforeEach(async () => {
	runtime = await createTestRuntime({}, { faces: new ScriptedFaceEngine() });
	ctx = runtime.ctx;
});
afterEach(async () => {
	await runtime.dispose();
});
const measure = (seed = 731) => calibrateFaces(ctx.db, TEST_FACE_MODEL, { seed });

it("counts both sides of every threshold, including equality, and only suggests changes", async () => {
	await seedCalibration(ctx);
	const report = await measure();
	expect(report.peopleWithMultipleFaces).toBe(8);
	expect(report.same).toEqual({ count: 8, min: 0.5, median: 1, max: 1 });
	expect(report.different).toEqual({
		count: 128,
		min: 0,
		median: 0,
		max: expect.closeTo(3 / Math.sqrt(29), 6),
	});
	expect(report.sample).toBeNull();
	expect(report.rows).toEqual(
		Array.from({ length: 31 }, (_, i) => ({
			threshold: (30 + i) / 100,
			missed: i > 20 ? 1 : 0,
			falseMatches: i < 26 ? 1 : 0,
		})),
	);
	expect(report.suggestion).toEqual({ suggestThreshold: 0.5, strongThreshold: 0.56 });
	expect(await readSetting(ctx.db, "face")).toEqual({
		suggestThreshold: 0.363,
		strongThreshold: 0.5,
	});
});

it("caps the candidate at the prompt and withholds impossible recommendations", async () => {
	const last = await seedCalibration(ctx);
	const replace = async (vector: Float32Array) =>
		ctx.db
			.updateTable("face")
			.set({ embedding: embeddingToBytes(vector) })
			.where("id", "=", last)
			.execute();
	await replace(embedding({ 0: 1 }));
	expect(await measure()).toMatchObject({ reason: "falseMatchesRemain", suggestion: null });
	await replace(embedding({ 0: 3, 11: 4, 12: 4 }));
	const report = await measure();
	expect(report.rows[15]?.falseMatches).toBe(1);
	expect(report.suggestion).toEqual({ suggestThreshold: 0.47, strongThreshold: 0.47 });
	await insertFace(ctx, embedding({ 60: 1 }), {
		personId: (
			await ctx.db
				.selectFrom("face")
				.select("person_id")
				.where("id", "=", last)
				.executeTakeFirstOrThrow()
		).person_id,
	});
	expect(await measure()).toMatchObject({ reason: "tooManyMisses", suggestion: null });
});

it("follows merged links, includes archived people and ignores unconfirmed and old-model faces", async () => {
	const a = await calibrationPerson(ctx, "甲");
	const b = await calibrationPerson(ctx, "乙");
	const c = await calibrationPerson(ctx, "丙");
	await mergePeople(ctx, a, b, "owner");
	await archivePerson(ctx, c, "owner");
	const x = embedding({ 0: 1 });
	await insertFace(ctx, x, { personId: a });
	await insertFace(ctx, x, { personId: b });
	await insertFace(ctx, embedding({ 1: 1 }), { personId: c });
	await insertFace(ctx, x, { personId: c, model: "old" });
	await insertFace(ctx, x);
	expect(await measure()).toMatchObject({
		peopleWithMultipleFaces: 1,
		same: { count: 1, median: 1 },
		different: { count: 2, median: 0 },
		reason: "insufficient",
		suggestion: null,
	});
});

async function manyFaces(n: number) {
	const people = await Promise.all(
		["A", "B", "C", "D", "E"].map((name) => calibrationPerson(ctx, name)),
	);
	const first = await insertFace(ctx, embedding({ 0: 1 }), { personId: people[0] ?? null });
	const template = await ctx.db
		.selectFrom("face")
		.selectAll()
		.where("id", "=", first)
		.executeTakeFirstOrThrow();
	// The first and last faces are the only identical cross-person pair.
	const rows = Array.from({ length: n - 1 }, (_, i) => ({
		...template,
		id: newId(),
		person_id: people[(i + 1) % 5] ?? null,
		embedding: embeddingToBytes(
			i === n - 2 ? embedding({ 0: 1 }) : embedding({ [1 + (i % 100)]: 1, 101: (i % 17) / 10 }),
		),
	}));
	for (const part of chunk(rows)) await ctx.db.insertInto("face").values(part).execute();
}

it("samples deterministically and retains the closest different-person pairs once", async () => {
	await manyFaces(505);
	const report = await measure();
	expect(report).toEqual(await measure());
	expect(report.sample).toMatchObject({ seed: 731, random: 10000 });
	expect(report.same.count).toBe(25250);
	expect(report.differentTotal).toBe(102010);
	expect(report.different.max).toBe(1);
	expect(report.different.count).toBeLessThanOrEqual(10505);
	expect((await measure(42)).rows).not.toEqual(report.rows);
});

it("publishes progress and cancels a running measurement without a late result", async () => {
	// Enough pairs for two progress checkpoints. Cross both time thresholds at each one.
	await manyFaces(300);
	let elapsed = 0;
	using clock = vi.spyOn(performance, "now");
	clock.mockImplementation(() => (elapsed += 200));
	const { id } = await queueCalibration(ctx);
	const progress = new Hold(writesColumn("job", "result_json"));
	const work = createCardWork({ ...ctx, db: ctx.db.withPlugin(progress) });
	try {
		await work.start();
		await progress.reached;
		const current = await calibrationStatus(ctx, id);
		expect(current.status).toBe("running");
		expect(current.progress).toBeGreaterThan(0);
		expect((await cancelCalibration(ctx, id)).status).toBe("cancelled");
		progress.release();
		await work.idle();
		expect(await calibrationStatus(ctx, id)).toMatchObject({ status: "cancelled", report: null });
	} finally {
		progress.release();
		await work.stop();
	}
});
