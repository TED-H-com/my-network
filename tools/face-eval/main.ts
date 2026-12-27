import { readFile, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { measureFaces } from "../../src/server/domain/face-calibration.ts";
import { createFaceEngine } from "../../src/server/face/engine.ts";
import type { FaceEngine } from "../../src/server/face/types.ts";
import { faceSettingsSchema } from "../../src/shared/api.ts";
import { AppError, badRequest } from "../../src/shared/errors.ts";
import { type Manifest, readManifest } from "./manifest.ts";

interface Pair {
	first: string;
	second: string;
	samePerson: boolean;
	score: number;
}

export async function evaluate(
	engine: FaceEngine,
	manifest: Manifest,
	folder: string,
	includePairs: boolean,
) {
	const faces = [];
	const leftOut: { file: string; reason: string }[] = [];
	for (const [i, { file, person, expectedFaces }] of manifest.entries()) {
		process.stderr.write(`[${i + 1}/${manifest.length}] ${file}\n`);
		if (expectedFaces !== 1 || person === null) {
			leftOut.push({ file, reason: `expectedFaces is ${expectedFaces}` });
			continue;
		}
		const bytes = await readFile(join(folder, file));
		try {
			const detections = await engine.detect(bytes);
			detections.sort((a, b) => b.box.width * b.box.height - a.box.width * a.box.height);
			const largest = detections[0];
			if (!largest) {
				leftOut.push({ file, reason: "No usable face detected" });
				continue;
			}
			faces.push({ file, id: person, vector: await engine.embed(bytes, largest) });
		} catch (error) {
			if (!(error instanceof AppError && error.code === "bad_request")) throw error;
			leftOut.push({ file, reason: error.message });
		}
	}

	const current = faceSettingsSchema.parse({});
	const pairs: Pair[] = [];
	const lowestSame: Pair[] = [];
	const highestDifferent: Pair[] = [];
	const { report, extraRows } = await measureFaces(faces, {
		extraThresholds: [current.suggestThreshold, current.strongThreshold],
		onPair(a, b, score) {
			const samePerson = a.id === b.id;
			const pair = { first: a.file, second: b.file, samePerson, score };
			if (includePairs) pairs.push(pair);
			const extremes = samePerson ? lowestSame : highestDifferent;
			extremes.push(pair);
			extremes.sort((x, y) => (samePerson ? x.score - y.score : y.score - x.score));
			if (extremes.length > 3) extremes.pop();
		},
	});
	return {
		model: engine.model,
		people: new Set(faces.map((face) => face.id)).size,
		photosUsed: faces.length,
		leftOut,
		...report,
		current,
		currentRows: extraRows,
		lowestSame,
		highestDifferent,
		pairs,
	};
}

type Evaluation = Awaited<ReturnType<typeof evaluate>>;

function markdown(result: Evaluation) {
	const { model, people, photosUsed, leftOut, same, different, suggestion, reason } = result;
	const reasons = {
		insufficient: "Too few people with multiple photos or too few different-person pairs.",
		tooManyMisses: "Every threshold misses too many same-person pairs.",
		falseMatchesRemain: "Every threshold has false matches.",
	};
	function table(rows: Evaluation["rows"]) {
		return [
			"| Threshold | Misses | False matches |",
			"| ---: | ---: | ---: |",
			...rows.map(
				({ threshold, missed, falseMatches }) =>
					`| ${Number.isInteger(threshold * 100) ? threshold.toFixed(2) : threshold} | ${missed} | ${falseMatches} |`,
			),
		];
	}
	function extremes(pairs: Pair[]) {
		return pairs.length
			? pairs.map(
					({ first, second, score }) => `- ${score.toFixed(6)} — \`${first}\` / \`${second}\``,
				)
			: ["No pairs."];
	}
	return [
		"# Face recognition",
		"",
		`Model \`${model}\` · ${people} people · ${photosUsed} photos used · ${leftOut.length} left out`,
		"",
		`Same-person pairs ${same.count} · Different-person pairs ${different.count}`,
		"",
		"## Product defaults",
		"",
		...table(result.currentRows),
		"",
		"## Calibration",
		"",
		suggestion
			? `Suggested thresholds — suggest ${suggestion.suggestThreshold}, strong ${suggestion.strongThreshold}.`
			: `No suggestion. ${reason && reasons[reason]}`,
		"",
		...table(result.rows),
		"",
		"## Lowest same-person pairs",
		"",
		...extremes(result.lowestSame),
		"",
		"## Highest different-person pairs",
		"",
		...extremes(result.highestDifferent),
		"",
		"## Photos left out",
		"",
		...(leftOut.length
			? leftOut.map(({ file, reason }) => `- \`${file}\` — ${reason}`)
			: ["None."]),
		"",
	].join("\n");
}

async function main() {
	const { positionals, values } = parseArgs({
		allowPositionals: true,
		options: { json: { type: "string" } },
	});
	const [path, folder] = positionals;
	if (!path || !folder || positionals.length !== 2 || values.json === "")
		throw badRequest(
			"Usage: node tools/face-eval/main.ts <manifest.json> <image-folder> [--json <file>]",
		);
	const manifest = await readManifest(path);
	for (const { file } of manifest) {
		const image = join(folder, file);
		if (!(await stat(image)).isFile()) throw badRequest(`Expected a file at ${image}`);
	}
	const modelDir = resolve(
		import.meta.dirname,
		"../..",
		process.env.MYNETWORK_MODEL_DIR || "models",
	);
	const engine = await createFaceEngine({ modelDir });
	try {
		const result = await evaluate(engine, manifest, folder, Boolean(values.json));
		process.stdout.write(markdown(result));
		if (values.json) await writeFile(values.json, `${JSON.stringify(result, null, 2)}\n`);
		if (result.photosUsed < 2) throw badRequest("No pairs could be formed");
	} finally {
		await engine.close();
	}
}

if (import.meta.main) {
	main().catch((error: unknown) => {
		process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
		process.exitCode = 1;
	});
}
