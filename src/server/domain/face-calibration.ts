import { setImmediate } from "node:timers/promises";
import { calibrationRule, type FaceCalibration } from "../../shared/api.ts";
import type { Queryable } from "../db/schema.ts";
import { facesWithPicture } from "./face-status.ts";
import { bytesToEmbedding, cosineSimilarity } from "./faces.ts";
import { currentPersonId } from "./merge.ts";
import { readSetting } from "./settings.ts";

const ALL_PAIRS_LIMIT = 100_000;
const RANDOM_PAIRS = 10_000;
const pairs = (n: number) => (n * (n - 1)) / 2;

async function confirmations(db: Queryable, model: string) {
	const rows = await facesWithPicture(db)
		.innerJoin("person", "person.id", "face.person_id")
		.select(["face.embedding", "person.id", "person.status"])
		.where("face.model", "=", model)
		.orderBy("face.id")
		.execute();
	// Merges normally move faces. Resolve any remaining links once per merged person.
	const merged = new Map<string, string>();
	const faces = [];
	for (const row of rows) {
		let id = row.id;
		if (row.status === "merged") {
			id = merged.get(row.id) ?? (await currentPersonId(db, row.id));
			merged.set(row.id, id);
		}
		faces.push({ id, vector: bytesToEmbedding(row.embedding) });
	}
	return faces;
}

interface LabelledFace {
	id: string;
	vector: Float32Array;
}

function countPairs(faces: readonly LabelledFace[]) {
	const counts = new Map<string, number>();
	let sameTotal = 0;
	let peopleWithMultipleFaces = 0;
	for (const { id } of faces) {
		const previous = counts.get(id) ?? 0;
		sameTotal += previous;
		if (previous === 1) peopleWithMultipleFaces++;
		counts.set(id, previous + 1);
	}
	return { peopleWithMultipleFaces, sameTotal };
}

function summarize(scores: number[]) {
	scores.sort((a, b) => a - b);
	const count = scores.length;
	const lower = scores[Math.floor((count - 1) / 2)];
	const upper = scores[Math.floor(count / 2)];
	return {
		count,
		min: scores[0] ?? null,
		max: scores.at(-1) ?? null,
		median: lower === undefined || upper === undefined ? null : (lower + upper) / 2,
	};
}

function thresholds(same: number[], different: number[], levels: number[]) {
	// Both lists are sorted. Equality is a match, just as it is in matchEmbedding.
	let missed = 0;
	let below = 0;
	return levels.map((threshold) => {
		while ((same[missed] ?? Infinity) < threshold) missed++;
		while ((different[below] ?? Infinity) < threshold) below++;
		return { threshold, missed, falseMatches: different.length - below };
	});
}

function recommend(
	people: number,
	same: number,
	different: number,
	rows: FaceCalibration["rows"],
): Pick<FaceCalibration, "suggestion" | "reason"> {
	if (people < calibrationRule.people || different < calibrationRule.different)
		return { suggestion: null, reason: "insufficient" };
	const candidate = rows.findLast((row) => row.missed * 100 <= same * calibrationRule.missPercent);
	if (!candidate) return { suggestion: null, reason: "tooManyMisses" };
	const prompt = rows.find((row) => row.falseMatches === 0);
	if (!prompt) return { suggestion: null, reason: "falseMatchesRemain" };
	return {
		suggestion: {
			suggestThreshold: Math.min(candidate.threshold, prompt.threshold),
			strongThreshold: prompt.threshold,
		},
		reason: null,
	};
}

interface Pair {
	index: number;
	score: number;
}

interface CalibrationOptions {
	seed?: number;
	progress?: (fraction: number) => Promise<void>;
}

export async function calibrateFaces(
	db: Queryable,
	model: string,
	options: CalibrationOptions = {},
): Promise<FaceCalibration> {
	const faces = await confirmations(db, model);
	const { report } = await measureFaces(faces, { ...options, sampleLargeSets: true });
	return { model, current: await readSetting(db, "face"), ...report };
}

interface MeasurementOptions<T> extends CalibrationOptions {
	sampleLargeSets?: boolean;
	extraThresholds?: number[];
	onPair?: (a: T, b: T, score: number) => void;
}

/** Visit every unordered pair once. Only the reported different-person distribution is sampled:
 * each face's closest other person is exact, so a zero false-match count really is zero. */
export async function measureFaces<T extends LabelledFace>(
	faces: readonly T[],
	{
		seed = 731,
		progress,
		sampleLargeSets = false,
		extraThresholds = [],
		onPair,
	}: MeasurementOptions<T> = {},
) {
	const { peopleWithMultipleFaces, sameTotal } = countPairs(faces);
	const total = pairs(faces.length);
	const differentTotal = total - sameTotal;
	const sample = sampleLargeSets && differentTotal > ALL_PAIRS_LIMIT;
	const same: number[] = [];
	const different: number[] = [];
	const nearest: Pair[] = [];
	const random: Pair[] = [];
	let state = seed;
	let seen = 0;
	let index = 0;
	let lastYield = performance.now();
	for (const [i, a] of faces.entries()) {
		for (let j = i + 1; j < faces.length; j++) {
			const b = faces[j];
			if (!b) continue;
			const score = cosineSimilarity(a.vector, b.vector);
			onPair?.(a, b, score);
			if (a.id === b.id) same.push(score);
			else if (!sample) different.push(score);
			else {
				if (score > (nearest[i]?.score ?? -Infinity)) nearest[i] = { index, score };
				if (score > (nearest[j]?.score ?? -Infinity)) nearest[j] = { index, score };
				// Reservoir sampling without replacement in stable face-id order.
				seen++;
				if (seen <= RANDOM_PAIRS) random.push({ index, score });
				else {
					state = (Math.imul(1664525, state) + 1013904223) >>> 0;
					const slot = Math.floor((state / 2 ** 32) * seen);
					if (slot < RANDOM_PAIRS) random[slot] = { index, score };
				}
			}
			index++;
			if (index % 16384 === 0 && performance.now() - lastYield >= 16) {
				await setImmediate();
				await progress?.(index / total);
				lastYield = performance.now();
			}
		}
	}
	const selected = new Map<number, number>();
	for (const pair of nearest) selected.set(pair.index, pair.score);
	const sampling = sample ? { seed, nearest: selected.size, random: random.length } : null;
	for (const pair of random) selected.set(pair.index, pair.score);
	for (const score of selected.values()) different.push(score);
	const sameSummary = summarize(same);
	const differentSummary = summarize(different);
	const rows = thresholds(
		same,
		different,
		Array.from({ length: 31 }, (_, i) => (30 + i) / 100),
	);
	const report = {
		peopleWithMultipleFaces,
		same: sameSummary,
		different: differentSummary,
		differentTotal,
		sample: sampling,
		rows,
		...recommend(peopleWithMultipleFaces, same.length, different.length, rows),
	};
	return {
		report,
		extraRows: thresholds(
			same,
			different,
			extraThresholds.toSorted((a, b) => a - b),
		),
	};
}
