import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, it } from "vitest";
import { measureFaces } from "../../src/server/domain/face-calibration.ts";
import { FACE_MODEL_FILES, FACE_MODEL_ID } from "../../src/server/face/models.ts";
import { faceSettingsSchema } from "../../src/shared/api.ts";
import { embedding, photoBytes, ScriptedFaceEngine } from "../../test/helpers/faces.ts";
import { evaluate } from "./main.ts";
import { manifestSchema, readManifest } from "./manifest.ts";

const root = resolve(import.meta.dirname, "../..");
const modelDir = resolve(root, process.env.MYNETWORK_MODEL_DIR || "models");
const missing = FACE_MODEL_FILES.some(({ name }) => !existsSync(join(modelDir, name)));
const skip = missing && process.env.MYNETWORK_REQUIRE_MODELS !== "1";
const fixtures = join(root, "test/fixtures/faces");
const manifest = join(fixtures, "manifest.json");
const run = (...args: string[]) =>
	promisify(execFile)(process.execPath, [join(import.meta.dirname, "main.ts"), ...args]);

let dir: string;
let path: string;
beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "mn-face-eval-"));
	path = join(dir, "manifest.json");
});
afterEach(async () => {
	await rm(dir, { recursive: true, force: true });
});

it("counts equality as a match and recommends thresholds from all 31 rows", async () => {
	const faces = Array.from({ length: 8 }, (_, i) => {
		const face = { id: String(i), vector: embedding({ [i]: 1 }) };
		return [face, face];
	}).flat();
	faces[1] = { id: "0", vector: embedding({ 0: 1, 8: 1, 9: 1, 10: 1 }) };
	faces.push({ id: "8", vector: embedding({ 0: 3, 11: 4, 12: 2 }) });
	const { report } = await measureFaces(faces);
	expect(report.same).toEqual({ count: 8, min: 0.5, median: 1, max: 1 });
	expect(report.different).toEqual({
		count: 128,
		min: 0,
		median: 0,
		max: expect.closeTo(3 / Math.sqrt(29), 6),
	});
	expect(report.rows).toEqual(
		Array.from({ length: 31 }, (_, i) => ({
			threshold: (30 + i) / 100,
			missed: i > 20 ? 1 : 0,
			falseMatches: i < 26 ? 1 : 0,
		})),
	);
	expect(report.suggestion).toEqual({ suggestThreshold: 0.5, strongThreshold: 0.56 });
});

it("keeps every different-person score above the contact sampling limit", async () => {
	const vector = embedding({ 0: 1 });
	const { report } = await measureFaces(
		Array.from({ length: 448 }, (_, i) => ({ id: String(i), vector })),
	);
	expect(report.sample).toBeNull();
	expect(report.different.count).toBe(100128);
	expect(report.rows[0]?.falseMatches).toBe(100128);
});

it.skipIf(skip)(
	"reproduces the portrait results in Markdown and JSON with every pair",
	async () => {
		const json = join(dir, "scores.json");
		const { stdout, stderr } = await run(manifest, fixtures, "--json", json);
		const result: Awaited<ReturnType<typeof evaluate>> = JSON.parse(await readFile(json, "utf8"));
		expect(result).toMatchObject({
			model: FACE_MODEL_ID,
			people: 13,
			photosUsed: 33,
			same: { count: 27 },
			different: { count: 501 },
			current: faceSettingsSchema.parse({}),
		});
		expect(result.leftOut.map((item) => item.file)).toEqual([
			"group-1.jpg",
			"group-2.jpg",
			"group-3.jpg",
		]);
		expect(result.pairs).toHaveLength(528);
		expect(
			new Set(result.pairs.map((pair) => [pair.first, pair.second].sort().join("/"))).size,
		).toBe(528);
		const same = result.pairs.filter((pair) => pair.samePerson).sort((a, b) => a.score - b.score);
		const different = result.pairs
			.filter((pair) => !pair.samePerson)
			.sort((a, b) => b.score - a.score);
		expect(same).toHaveLength(27);
		expect(same[0]?.score).toBeGreaterThanOrEqual(0.42);
		expect(result.lowestSame).toEqual(same.slice(0, 3));
		expect(result.highestDifferent).toEqual(different.slice(0, 3));
		expect(result.currentRows[0]).toMatchObject({ threshold: 0.363, missed: 0 });
		expect(result.currentRows[0]?.falseMatches).toBeLessThanOrEqual(4);
		expect(result.currentRows[1]).toMatchObject({ threshold: 0.5, falseMatches: 0 });
		expect(result.rows).toHaveLength(31);
		for (const { threshold, missed, falseMatches } of [...result.currentRows, ...result.rows]) {
			expect(missed).toBe(same.filter((pair) => pair.score < threshold).length);
			expect(falseMatches).toBe(different.filter((pair) => pair.score >= threshold).length);
			expect(stdout).toContain(
				`| ${threshold === 0.363 ? threshold : threshold.toFixed(2)} | ${missed} | ${falseMatches} |`,
			);
		}
		expect(stdout).toContain(FACE_MODEL_ID);
		expect(stdout).toContain("Suggested thresholds");
		for (const pair of [...result.lowestSame, ...result.highestDifferent]) {
			expect(stdout).toContain(`\`${pair.first}\` / \`${pair.second}\``);
		}
		expect(stderr).toContain("[1/36]");
		expect(stdout).not.toContain("[1/36]");
	},
	// About 4 s alone: a child process loads both models and reads 36 photos. A shared CI runner
	// can make it several times slower (the showcase face check reached 30 s there).
	120_000,
);

it("uses the largest detection and leaves out a photo with no face", async () => {
	const engine = new ScriptedFaceEngine();
	const vector = embedding({ 0: 1 });
	engine.next({ vector: embedding({ 1: 1 }), size: 64 }, { vector, size: 96 });
	engine.next();
	engine.next({ vector });
	const portraits = (await readManifest(manifest)).slice(0, 3);
	const result = await evaluate(engine, portraits, fixtures, false);
	expect(result.same).toEqual({ count: 1, min: 1, median: 1, max: 1 });
	expect(result.leftOut).toEqual([{ file: portraits[1]?.file, reason: "No usable face detected" }]);
	expect(result.pairs).toHaveLength(0);
});

it.skipIf(skip)(
	"lists blank and unreadable images and exits unsuccessfully without pairs",
	async () => {
		const [portrait] = await readManifest(manifest);
		await writeFile(join(dir, "blank.jpg"), await photoBytes());
		await writeFile(join(dir, "bad.jpg"), "broken");
		await writeFile(
			path,
			JSON.stringify(
				["blank.jpg", "bad.jpg"].map((file) => ({ ...portrait, file, expectedFaces: undefined })),
			),
		);
		await expect(run(path, dir)).rejects.toMatchObject({
			code: 1,
			stderr: expect.stringContaining("No pairs"),
			stdout: expect.stringMatching(/blank.jpg.*No usable face.*\n.*bad.jpg.*Could not decode/),
		});
	},
	// A child process loads both models; leave room on a shared CI runner.
	120_000,
);

it("rejects unknown fields, missing labels, duplicate files and malformed digests", async () => {
	const [portrait] = await readManifest(manifest);
	for (const change of [
		{ unknown: 1 },
		{ person: null },
		{ sha256: "0".repeat(63) },
		{ sha256: "x".repeat(64) },
	])
		expect(manifestSchema.safeParse([{ ...portrait, ...change }]).success).toBe(false);
	expect(manifestSchema.safeParse([portrait, portrait]).success).toBe(false);
	expect(
		manifestSchema.parse([
			{ ...portrait, expectedFaces: undefined, died: 1865, notes: "Portrait" },
		])[0]?.expectedFaces,
	).toBe(1);
	await writeFile(path, JSON.stringify([{ ...portrait, typo: 1 }]));
	await expect(run(path, dir)).rejects.toMatchObject({
		code: 1,
		stderr: expect.stringContaining("Invalid manifest"),
	});
	await writeFile(path, "[");
	await expect(run(path, dir)).rejects.toMatchObject({
		code: 1,
		stderr: expect.stringContaining("Invalid JSON"),
	});
});

it("fails if any listed file is missing, including a group photo", async () => {
	const entries = await readManifest(manifest);
	await writeFile(path, JSON.stringify(entries.slice(-1)));
	await expect(run(path, dir)).rejects.toMatchObject({
		code: 1,
		stderr: expect.stringContaining("group-3.jpg"),
	});
});
