import { existsSync } from "node:fs";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import type { Command } from "commander";
import { openDatabase } from "../../server/db/connect.ts";
import { confirmedFaceCounts } from "../../server/domain/face-status.ts";
import {
	checkModels,
	downloadModels,
	FACE_MODEL_FILES,
	FACE_MODEL_ID,
} from "../../server/face/models.ts";
import { AppError } from "../../shared/errors.ts";
import { config, dataOption, type Installation, out } from "../common.ts";

// The build-stage tools are absent from the installed package. Use their shared downloader
// with the same HTTPS restriction on each hop, including GitHub's large-file redirects.
async function fetchModels(dir: string) {
	await downloadModels(dir, {
		signal: AbortSignal.timeout(30 * 60 * 1000),
		async fetch(input, init) {
			let url = new URL(input instanceof Request ? input.url : input.toString());
			for (let redirects = 0; redirects <= 10; redirects++) {
				if (url.protocol !== "https:")
					throw new AppError("bad_request", "Model downloads require HTTPS");
				const response = await fetch(url, { ...init, redirect: "manual" });
				const next = response.headers.get("location");
				if (!next || ![301, 302, 303, 307, 308].includes(response.status)) return response;
				await response.body?.cancel();
				url = new URL(next, url);
			}
			throw new AppError("upstream_failed", "Too many redirects downloading a face model");
		},
	});
}

async function status(dir: string) {
	const { present, missing } = await checkModels(dir);
	out(`Model directory: ${dir}`);
	for (const file of FACE_MODEL_FILES) {
		if (missing.includes(file)) {
			out(`${file.name} missing, expected ${file.bytes} bytes, SHA-256 unavailable`);
		} else {
			const valid = present.includes(file);
			const size = valid ? file.bytes : (await stat(join(dir, file.name))).size;
			out(`${file.name} present, ${size} bytes, SHA-256 ${valid ? "matches" : "mismatch"}`);
		}
	}
	return present.length === FACE_MODEL_FILES.length;
}

async function reportStatus(options: Installation) {
	const installation = config(options);
	const ready = await status(installation.modelDir);
	const model = ready && installation.faceModels !== "off" ? FACE_MODEL_ID : null;
	let counts = { current: 0, pending: 0, unmatched: 0 };
	if (installation.backend !== "local" || existsSync(join(installation.dataDir, "my-network.db"))) {
		const database = await openDatabase(installation, { migrate: false });
		try {
			counts = await confirmedFaceCounts(database.db, model);
		} finally {
			await database.close();
		}
	}
	out(
		`Confirmed faces: ${counts.current} current, ${counts.pending} pending, ${counts.unmatched} unmatched`,
	);
}

export function modelCommands(program: Command) {
	const models = program.command("models").description("manage the local face models");
	models
		.command("status")
		.description("check model files and confirmed face counts")
		.addOption(dataOption())
		.action(reportStatus);
	models
		.command("fetch")
		.description("download and verify missing or damaged models")
		.addOption(dataOption())
		.action(async (options: Installation) => {
			const { modelDir } = config(options);
			await fetchModels(modelDir);
			await status(modelDir);
		});
}
