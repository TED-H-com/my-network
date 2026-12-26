/// <reference lib="esnext.disposable" />
import { execFile } from "node:child_process";
import { access, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs, promisify } from "node:util";
import { chromium, request } from "@playwright/test";
import { z } from "zod";
import { AppError } from "../../src/shared/errors.ts";
import { UI_LANGUAGES } from "../../src/shared/vocab.ts";
import { REPO_ROOT, startE2EServer } from "../../test/e2e/support/server.ts";
import { capture } from "./capture.ts";
import { screens } from "./screens.ts";
import { seed } from "./seed.ts";

async function run() {
	const { values } = parseArgs({
		options: {
			out: { type: "string" },
			"web-dir": { type: "string" },
			widths: { type: "string", default: "390,1440" },
			langs: { type: "string", default: "zh-TW,en" },
			scale: { type: "string", default: "1" },
		},
	});
	if (!values.out) throw new AppError("bad_request", "Pass --out <directory>");
	const out = resolve(values.out);
	const scale = Number(z.enum(["1", "2"]).parse(values.scale));
	const widths = new Set(
		z.array(z.coerce.number().int().min(320).max(4096)).parse(values.widths.split(",")),
	);
	const languages = new Set(z.array(z.enum(UI_LANGUAGES)).parse(values.langs.split(",")));
	await mkdir(out, { recursive: true });
	await using cleanup = new AsyncDisposableStack();
	const temp = await mkdtemp(join(tmpdir(), "mn-showcase-"));
	cleanup.defer(() => rm(temp, { recursive: true, force: true }));
	const web = values["web-dir"] ? resolve(values["web-dir"]) : join(temp, "web");
	if (!values["web-dir"])
		await promisify(execFile)(
			process.execPath,
			["node_modules/vite/bin/vite.js", "build", "--outDir", web, "--emptyOutDir"],
			{ cwd: REPO_ROOT },
		);
	await access(join(web, "index.html"));
	// Settings displays the model path. Keep the local account name out of published images.
	const models = join(temp, "models");
	await symlink(join(REPO_ROOT, "models"), models, "dir");
	const server = await startE2EServer({
		env: {
			MYNETWORK_TIME_ZONE: "Asia/Taipei",
			MYNETWORK_MODEL_DIR: models,
			MYNETWORK_WEB_DIR: web,
			MYNETWORK_FACE_MODELS: "manual",
		},
	});
	cleanup.defer(() => server.stop());
	const api = await request.newContext({
		baseURL: server.url,
		extraHTTPHeaders: { Origin: server.url },
	});
	cleanup.defer(() => api.dispose());
	const { recipes, ids, searchPhoto } = await seed(api, server);
	await writeFile(join(out, "faces.json"), `${JSON.stringify(recipes, null, 2)}\n`);
	const browser = await chromium.launch({ headless: true });
	cleanup.defer(() => browser.close());
	const index = [];
	const failed = [];
	for (const width of widths)
		for (const language of languages) {
			for (const entry of screens(ids, width, language)) {
				try {
					index.push(await capture(browser, api, server.url, out, entry, searchPhoto, scale));
				} catch (error) {
					failed.push(entry.file);
					process.stderr.write(`${entry.file} failed — ${error}\n`);
				}
			}
			process.stdout.write(`${width} ${language} finished\n`);
		}
	await writeFile(join(out, "index.json"), `${JSON.stringify(index, null, 2)}\n`);
	process.stdout.write(`Saved ${index.length} screenshots to ${out}\n`);
	if (failed.length) throw new AppError("internal", `Failed screens — ${failed.join(", ")}`);
}
run().catch((error: unknown) => {
	process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
	process.exitCode = 1;
});
