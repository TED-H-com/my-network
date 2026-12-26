import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { pruneOnnxruntime } from "./prune-onnxruntime.ts";

let root: string;
const linux = "bin/napi-v6/linux";
const library = "libonnxruntime.so.1";
const binding = "onnxruntime_binding.node";

async function put(name: string) {
	const path = join(root, name);
	await mkdir(dirname(path), { recursive: true });
	await writeFile(path, name);
}

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "mn-onnx-"));
	for (const name of [
		"package.json",
		"bin/napi-v5/linux/x64/old.node",
		"bin/napi-v6/win32/x64/onnxruntime.dll",
		"bin/napi-v6/darwin/arm64/libonnxruntime.1.dylib",
		`${linux}/x64/libonnxruntime_providers_shared.so`,
		`${linux}/x64/libonnxruntime_providers_cuda.so`,
		`${linux}/x64/libonnxruntime_providers_tensorrt.so`,
	])
		await put(name);
	for (const arch of ["arm64", "x64"]) {
		await put(`${linux}/${arch}/${library}`);
		await put(`${linux}/${arch}/${binding}`);
	}
});

afterEach(async () => {
	await rm(root, { recursive: true, force: true });
});

it.each([
	["amd64", "x64"],
	["arm64", "arm64"],
] as const)(
	"keeps only the Linux CPU files for %s and leaves package metadata intact",
	async (arch, platform) => {
		const dir = join(linux, platform);
		await pruneOnnxruntime(root, arch);
		await pruneOnnxruntime(root, arch);
		const expected = ["package.json", join(dir, library), join(dir, binding)];
		expect((await readdir(root, { recursive: true })).sort()).toEqual(
			["bin", join("bin", "napi-v6"), join("bin", "napi-v6", "linux"), dir, ...expected].sort(),
		);
		for (const file of expected) {
			expect(await readFile(join(root, file), "utf8")).toBe(file.replaceAll("\\", "/"));
		}
	},
);

it("refuses unknown architectures before pruning", async () => {
	await expect(pruneOnnxruntime(root, "386")).rejects.toThrow("TARGETARCH");
	expect(await readdir(join(root, linux))).toHaveLength(2);
});

it.each(["", library, binding])(
	"detects a missing target path (%s) before pruning",
	async (name) => {
		await rm(join(root, linux, "arm64", name), { recursive: true });
		const before = await readdir(root, { recursive: true });
		await expect(pruneOnnxruntime(root, "arm64")).rejects.toThrow("arm64");
		expect((await readdir(root, { recursive: true })).sort()).toEqual(before.sort());
	},
);

it("does not follow an architecture symlink to delete files elsewhere", async () => {
	await rm(join(root, linux, "arm64"), { recursive: true });
	await symlink("x64", join(root, linux, "arm64"), "dir");
	await expect(pruneOnnxruntime(root, "arm64")).rejects.toThrow("arm64");
	expect(await readdir(join(root, linux, "x64"))).toContain("libonnxruntime_providers_cuda.so");
});
