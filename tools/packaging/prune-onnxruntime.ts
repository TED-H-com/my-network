import { lstatSync } from "node:fs";
import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { AppError } from "../../src/shared/errors.ts";

const cpuFiles = ["libonnxruntime.so.1", "onnxruntime_binding.node"];

export async function pruneOnnxruntime(packageDir: string, targetArch: string): Promise<void> {
	if (targetArch !== "amd64" && targetArch !== "arm64") {
		throw new AppError("bad_request", `Unsupported TARGETARCH: ${targetArch}`);
	}

	// Validate the entire path before deleting anything, including on a package layout change.
	const remove: string[] = [];
	let dir = packageDir;
	for (const part of ["bin", "napi-v6", "linux", targetArch === "amd64" ? "x64" : "arm64"]) {
		if (dir !== packageDir) {
			for (const name of await readdir(dir)) {
				if (name !== part) remove.push(join(dir, name));
			}
		}
		dir = join(dir, part);
		if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) {
			throw new AppError("not_configured", `Expected ONNX Runtime directory at ${dir}`);
		}
	}
	for (const name of cpuFiles) {
		const path = join(dir, name);
		const file = lstatSync(path, { throwIfNoEntry: false });
		if (!file?.isFile() || file.size === 0) {
			throw new AppError("not_configured", `Expected ONNX Runtime CPU binary at ${path}`);
		}
	}
	for (const name of await readdir(dir)) {
		if (!cpuFiles.includes(name)) remove.push(join(dir, name));
	}
	for (const path of remove) await rm(path, { recursive: true });
}
