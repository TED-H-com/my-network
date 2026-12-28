import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, symlink, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { tempDirectory } from "../../../test/helpers/temp-directory.ts";
import { createLogger } from "../log.ts";
import { checkModels, downloadModels, FACE_MODEL_FILES } from "./models.ts";
import { createFaceProvision } from "./provision.ts";

const bytes = Buffer.from("ONNX");
const file = {
	...FACE_MODEL_FILES[0],
	bytes: bytes.length,
	url: `data:application/octet-stream;base64,${bytes.toString("base64")}`,
	sha256: createHash("sha256").update(bytes).digest("hex"),
};
const cannotWrite = (dir: string) => ({
	code: "internal",
	message: `Cannot write face models into ${dir}`,
});

it("checks both pinned models by default and reports an uncreatable directory before fetching", async () => {
	const root = await tempDirectory("mn-model-dir-");
	// A dangling directory link looks absent to stat, but mkdir cannot replace it.
	const dir = join(root, "models");
	await symlink(join(root, "missing"), dir, "dir");
	await expect(
		downloadModels(dir, {
			fetch: async () => {
				throw new Error("Unexpected download");
			},
		}),
	).rejects.toMatchObject(cannotWrite(dir));
	expect((await checkModels(dir)).missing).toEqual(FACE_MODEL_FILES);
	expect(await readdir(root)).toEqual(["models"]);
});

it("preserves a directory in the model slot and removes the part when rename fails", async () => {
	const dir = await tempDirectory("mn-rename-");
	const target = join(dir, file.name);
	await mkdir(target);
	await writeFile(join(target, "owner"), "keep");
	await expect(downloadModels(dir, { files: [file] })).rejects.toMatchObject(cannotWrite(dir));
	expect(await readFile(join(target, "owner"), "utf8")).toBe("keep");
	expect(await readdir(dir)).toEqual([file.name]);
});

it("keeps the digest error when another cleanup already removed the part", async () => {
	const dir = await tempDirectory("mn-cleanup-");
	await expect(
		downloadModels(dir, {
			files: [{ ...file, sha256: FACE_MODEL_FILES[0].sha256 }],
			async fetch(url, options) {
				const [part] = await readdir(dir);
				if (!part?.endsWith(".part")) throw new Error("Missing partial download");
				await unlink(join(dir, part));
				return fetch(url, options);
			},
		}),
	).rejects.toMatchObject({
		code: "upstream_failed",
		message: `Size or SHA-256 mismatch for ${file.name}`,
	});
	expect(await readdir(dir)).toEqual([]);
});

// Limit only this child process. It can open the part but the first write exceeds its quota.
it.skipIf(!existsSync("/usr/bin/prlimit"))(
	"reports a local disk write failure and preserves the installed file",
	async () => {
		const dir = await tempDirectory("mn-disk-");
		await writeFile(join(dir, file.name), "previous");
		const output = execFileSync(
			"/usr/bin/prlimit",
			[
				"--fsize=0",
				process.execPath,
				"--input-type=module",
				"-e",
				`
		import {downloadModels} from "./src/server/face/models.ts";
		process.on("SIGXFSZ",()=>{});
		try{
			await downloadModels(process.argv[1],{files:[JSON.parse(process.argv[2])]});
		}catch(error){
			console.log(JSON.stringify({code:error.code,message:error.message,cause:error.cause?.code}));
		}
	`,
				dir,
				JSON.stringify(file),
			],
			{ encoding: "utf8" },
		);
		expect(JSON.parse(output)).toEqual({ ...cannotWrite(dir), cause: "EFBIG" });
		expect(await readFile(join(dir, file.name), "utf8")).toBe("previous");
		expect(await readdir(dir)).toEqual([file.name]);
	},
);

it("keeps download progress during a concurrent missing-file check", async () => {
	const modelDir = await tempDirectory("mn-progress-");
	const provision = createFaceProvision({
		modelDir,
		mode: "manual",
		log: createLogger("silent"),
		files: [file],
		async download(dir, options) {
			expect(await provision.load()).toBeNull();
			expect(provision.status()).toMatchObject({
				state: "downloading",
				progress: { total: file.bytes, received: 0 },
			});
			await downloadModels(dir, options);
		},
	});
	try {
		await expect(provision.install()).rejects.toMatchObject({
			code: "not_configured",
			message: expect.stringContaining("Missing or damaged face models"),
		});
		expect(provision.status()).toMatchObject({ state: "failed", progress: null });
		expect(await readFile(join(modelDir, file.name))).toEqual(bytes);
	} finally {
		await provision.close();
	}
});

it("does not start a download when closed during the initial model check", async () => {
	const modelDir = await tempDirectory("mn-closing-");
	const provision = createFaceProvision({
		modelDir,
		mode: "manual",
		log: createLogger("silent"),
		files: [file],
	});
	const installing = provision.install();
	await provision.close();
	await expect(installing).rejects.toMatchObject({
		code: "internal",
		message: "The face engine is closed",
	});
	expect(provision.engine).toBeNull();
	expect(await readdir(modelDir)).toEqual([]);
});
