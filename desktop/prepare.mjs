// Ship the regular Node runtime and matching native binaries. Electron has a
// different ABI, so rebuilding sqlite against Electron would break the CLI.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, cp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { checkModels, FACE_MODEL_FILES } from "../dist/server/face/models.js";
import { pruneOnnxruntime } from "../tools/packaging/prune-onnxruntime.ts";

const { arch, platform } = process;
if (!["linux-x64", "win32-x64", "darwin-arm64"].includes(`${platform}-${arch}`)) {
	throw new Error("Build on a supported native host (Linux x64, Windows x64, Apple Silicon)");
}
if (process.versions.node.split(".")[0] !== "24") {
	throw new Error("Use the official Node 24 distribution to prepare desktop releases");
}
const here = import.meta.dirname;
const root = dirname(here);
const stage = join(here, "stage");
const npm = process.env.npm_execpath;
if (!npm) throw new Error("Run npm run prepare-runtime in desktop/");

const modelDir = join(root, "models");
const { missing, damaged } = await checkModels(modelDir);
if (missing.length || damaged.length) throw new Error("Run node scripts/fetch-models.ts first");
await rm(stage, { recursive: true, force: true });
await mkdir(join(stage, "models"), { recursive: true });
for (const file of FACE_MODEL_FILES) {
	await copyFile(join(modelDir, file.name), join(stage, "models", file.name));
}
for (const file of ["package.json", "package-lock.json", "LICENSE", "third_party"]) {
	await cp(join(root, file), join(stage, file), { recursive: true });
}
for (const dir of ["cli", "server", "shared", "web"]) {
	await cp(join(root, "dist", dir), join(stage, "dist", dir), {
		recursive: true,
		filter: (path) => !path.endsWith(".map"),
	});
}
// Load only in this staged client, before the web app subscribes to connectivity changes.
const web = join(stage, "dist", "web");
const index = join(web, "index.html");
const html = await readFile(index, "utf8");
const head = '<script src="/appearance.js"></script>';
if (!html.includes(head)) throw new Error("Desktop cannot locate web startup scripts");
await copyFile(join(here, "loopback.js"), join(web, "loopback.js"));
await writeFile(index, html.replace(head, `<script src="/loopback.js"></script>\n    ${head}`));
await copyFile(join(here, "service.mjs"), join(stage, "service.mjs"));
await copyFile(process.execPath, join(stage, platform === "win32" ? "node.exe" : "node"));
const nodeHome = dirname(process.execPath);
const license = [join(nodeHome, "LICENSE"), join(nodeHome, "..", "LICENSE")].find(existsSync);
if (!license) throw new Error("Cannot locate Node LICENSE next to the Node distribution");
await copyFile(license, join(stage, "LICENSE-node.txt"));

execFileSync(process.execPath, [npm, "ci", "--omit=dev", "--no-audit", "--no-fund"], {
	cwd: stage,
	env: { ...process.env, ONNXRUNTIME_NODE_INSTALL: "skip" },
	stdio: "inherit",
});
await rm(join(stage, "node_modules", ".bin"), { recursive: true, force: true });
const sqlite = join(stage, "node_modules", "better-sqlite3", "prebuilds");
for (const target of await readdir(sqlite)) {
	if (target !== `${platform}-${arch}.node`) await rm(join(sqlite, target));
}
const onnx = join(stage, "node_modules", "onnxruntime-node");
if (platform === "linux") {
	await pruneOnnxruntime(onnx, "amd64");
} else {
	const binaries = join(onnx, "bin", "napi-v6");
	for (const target of await readdir(binaries)) {
		if (target !== platform) await rm(join(binaries, target), { recursive: true });
	}
	for (const target of await readdir(join(binaries, platform))) {
		if (target !== arch) await rm(join(binaries, platform, target), { recursive: true });
	}
}
