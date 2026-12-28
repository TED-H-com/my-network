import { Worker } from "node:worker_threads";
import sharp from "sharp";
import { afterAll, expect, it } from "vitest";
import { similarityTransform } from "../face/align.ts";
import { generateScene } from "./synthetic.ts";
import { createImagingWorker, standaloneWorker } from "./worker.ts";

afterAll(() => standaloneWorker.close());

it("projects the paper onto the desk and darkens only the exposed desk beside it with shadow enabled", async () => {
	const render = (shadow: boolean) =>
		generateScene({
			seed: 3,
			width: 320,
			height: 240,
			shadow,
			blur: false,
			noise: false,
			gradient: false,
		});
	const plain = await render(false);
	const shaded = await render(true);
	expect(shaded.quad).toEqual(plain.quad);
	for (const scene of [plain, shaded]) {
		expect(scene.face.data.length).toBe(1080 * 648 * 4);
		expect([...scene.face.data.subarray(0, 4)]).toEqual([250, 248, 239, 255]);
		const pixels = await sharp(scene.image).raw().toBuffer();
		const red = (x: number, y: number) => pixels[3 * (y * scene.width + x)];
		expect(red(10, 10)).toBe(124);
		expect(red(150, 130)).toBeGreaterThan(240);
		// Just beyond the right edge in this pose, inside the offset shadow.
		if (scene === shaded) expect(red(290, 90)).toBeLessThan(100);
		else expect(red(290, 90)).toBeGreaterThan(115);
	}
});

it.each([false, true])(
	"returns the original RGBA face and transparent surround with shadow=%s",
	async (shadow) => {
		// Black ink with half opacity distinguishes the alpha mask from every colour channel.
		const data = new Uint8Array(20 * 12 * 4);
		for (let i = 3; i < data.length; i += 4) data[i] = 128;
		const original = data.slice();
		const { face, card, shade } = await standaloneWorker.run({
			kind: "project",
			width: 20,
			height: 12,
			data,
			output: { width: 40, height: 32 },
			quad: [
				{ x: 10, y: 10 },
				{ x: 30, y: 10 },
				{ x: 30, y: 22 },
				{ x: 10, y: 22 },
			],
			shadow,
		});
		expect(data.byteLength).toBe(0);
		expect(face).toEqual(original);
		const expected = new Uint8Array(40 * 32 * 4);
		for (let y = 10; y < 22; y++) expected.set(original.subarray(0, 80), 4 * (40 * y + 10));
		expect(card).toEqual(expected);
		if (shadow) {
			expect(shade).toHaveLength(40 * 32);
			const row = shade?.subarray(16 * 40, 17 * 40);
			expect(row?.[0]).toBe(0);
			expect(row?.[9]).toBeGreaterThan(0);
			expect(row?.[9]).toBeLessThan(64);
			expect(row?.[10]).toBeGreaterThan(64);
			expect(row?.[20]).toBeGreaterThanOrEqual(127);
			expect(row?.[20]).toBeLessThanOrEqual(128);
		} else {
			expect(shade).toBeUndefined();
		}
	},
);

it("aligns a grayscale image to a square with linear interpolation and replicated borders", async () => {
	const { a, b, tx, ty } = similarityTransform(
		[
			{ x: 0, y: 0 },
			{ x: 2, y: 0 },
		],
		[
			{ x: 0.5, y: 1 },
			{ x: 2.5, y: 1 },
		],
	);
	const aligned = await standaloneWorker.run({
		kind: "align",
		width: 3,
		height: 2,
		data: Uint8Array.of(10, 30, 50, 70, 90, 110),
		transform: [a, -b, tx, b, a, ty],
		side: 4,
	});
	expect([...aligned]).toEqual([
		10, 20, 40, 50, 10, 20, 40, 50, 70, 80, 100, 110, 70, 80, 100, 110,
	]);
});

it("maps a native size failure to an internal image error and keeps the worker usable", async () => {
	// The buffer is correctly sized, but the affine remap requires dimensions below SHRT_MAX.
	const width = 32767;
	const job = standaloneWorker.run({
		kind: "align",
		width,
		height: 1,
		data: new Uint8Array(width),
		transform: [1, 0, 0, 0, 1, 0],
		side: 4,
	});
	await expect(job).rejects.toMatchObject({
		name: "AppError",
		code: "internal",
		status: 500,
		message: "Could not process the card image",
		details: undefined,
	});
	await expect(standaloneWorker.warmUp()).resolves.toBeGreaterThan(0);
});

it("reports initialization failure when Node denies the runtime access to process.binding", async () => {
	const restricted = createImagingWorker({
		spawn: (entry) => new Worker(entry, { execArgv: ["--permission", "--allow-fs-read=*"] }),
	});
	try {
		await expect(restricted.warmUp()).rejects.toMatchObject({
			code: "internal",
			status: 500,
			cause: { message: "OpenCV could not be initialized", cause: { code: "ERR_ACCESS_DENIED" } },
		});
	} finally {
		await restricted.close();
	}
});
