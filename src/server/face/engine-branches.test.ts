import { existsSync } from "node:fs";
import { copyFile, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { tempDirectory } from "../../../test/helpers/temp-directory.ts";
import { createLogger } from "../log.ts";
import { alignFace, TEMPLATE } from "./align.ts";
import { createFaceEngine } from "./engine.ts";
import { FACE_MODEL_FILES } from "./models.ts";
import { createFaceProvision } from "./provision.ts";
import { EMBEDDING_SIZE } from "./types.ts";
import { letterbox } from "./yunet.ts";

it("rejects a short RGB buffer at alignment and reports YuNet resize failure", async () => {
	const short = { width: 2, height: 2, data: Buffer.alloc(11) };
	expect(() => alignFace(short, TEMPLATE)).toThrow(
		expect.objectContaining({ code: "bad_request", message: "Invalid RGB image dimensions" }),
	);
	await expect(letterbox(short)).rejects.toMatchObject({
		code: "internal",
		message: "Could not resize image for YuNet",
		cause: expect.any(Error),
	});
});

const modelDir = resolve(
	import.meta.dirname,
	"../../..",
	process.env.MYNETWORK_MODEL_DIR ?? "./models",
);
const absent = FACE_MODEL_FILES.some((file) => !existsSync(join(modelDir, file.name)));
if (absent && process.env.MYNETWORK_REQUIRE_MODELS === "1")
	throw new Error(`Face models required in ${modelDir}`);
const face = { landmarks: TEMPLATE, score: 1, box: { x: 8, y: 8, width: 96, height: 96 } };
const image = () =>
	sharp({ create: { width: 112, height: 112, channels: 4, background: "#fff" } })
		.png()
		.toBuffer();

describe.skipIf(absent)("installed face models", () => {
	it("joins an installed load, rejects invalid crops and recovers after a native crop error", async () => {
		const provision = createFaceProvision({
			modelDir,
			mode: "manual",
			log: createLogger("silent"),
			download: async () => {
				throw new Error("Unexpected download");
			},
		});
		try {
			const loading = provision.load();
			const engine = await provision.install();
			expect(await loading).toBe(engine);
			expect(provision.status().state).toBe("ready");
			const bytes = await image();
			for (const size of [0, 1.5, 16384])
				await expect(engine.crop(bytes, face, size)).rejects.toMatchObject({
					code: "bad_request",
					message: "Invalid WebP crop size",
				});
			const empty = { ...face, box: { x: 0, y: 0, width: -1, height: -1 } };
			await expect(engine.crop(bytes, empty)).rejects.toMatchObject({
				code: "internal",
				message: "Face processing failed",
				cause: expect.any(Error),
			});
			expect(await engine.crop(bytes, face, 1)).toMatchObject({
				width: 1,
				height: 1,
				mime: "image/webp",
			});
		} finally {
			await provision.close();
		}
	});

	const [detector, recognizer] = FACE_MODEL_FILES;
	it("reports the recognizer path if its graph fails after the detector loaded", async () => {
		const dir = await tempDirectory("mn-load-");
		await copyFile(join(modelDir, detector.name), join(dir, detector.name));
		const path = join(dir, recognizer.name);
		await writeFile(path, Buffer.alloc(recognizer.bytes));
		await expect(createFaceEngine({ modelDir: dir, verify: false })).rejects.toMatchObject({
			code: "not_configured",
			message: `Could not load face model at ${path}`,
		});
	});

	it.each([
		["missing output", "Unexpected SFace embedding format"],
		["non-finite weight", "Invalid SFace embedding"],
	])("rejects a same-size SFace graph with a %s", async (damage, message) => {
		const dir = await tempDirectory("mn-graph-");
		await copyFile(join(modelDir, detector.name), join(dir, detector.name));
		const graph = await readFile(join(modelDir, recognizer.name));
		// In the pinned ONNX graph, rename the final output in both the node and graph
		// declarations, or damage the first float in the final batch normalization bias.
		if (damage === "missing output") {
			for (const prefix of ["\x12\x03", "\x0a\x03"]) {
				const index = graph.indexOf(`${prefix}fc1`);
				expect(index).toBeGreaterThan(0);
				graph.write("bad", index + 2);
			}
		} else {
			const name = graph.indexOf("\x42\x08fc1_beta");
			expect(name).toBeGreaterThan(EMBEDDING_SIZE * 4);
			graph.writeFloatLE(Number.NaN, name - EMBEDDING_SIZE * 4);
		}
		await writeFile(join(dir, recognizer.name), graph);
		const engine = await createFaceEngine({ modelDir: dir, verify: false });
		try {
			await expect(engine.embed(await image(), face)).rejects.toMatchObject({
				code: "internal",
				message,
			});
		} finally {
			await engine.close();
		}
	});
});
