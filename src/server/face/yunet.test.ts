import { describe, expect, it } from "vitest";
import { MIN_FACE_SIDE } from "./types.ts";
import { decodeFaces, letterbox } from "./yunet.ts";

const full = { width: 640, height: 640, left: 0, top: 0, scaleX: 1, scaleY: 1 };

function predictions() {
	const outputs: Record<string, { data: Float32Array }> = {};
	function layer(stride: number) {
		const cols = 640 / stride;
		function tensor(key: string, channels: number) {
			const data = new Float32Array(cols ** 2 * channels);
			outputs[`${key}_${stride}`] = { data };
			return data;
		}
		const cls = tensor("cls", 1);
		const obj = tensor("obj", 1);
		const boxes = tensor("bbox", 4);
		const points = tensor("kps", 10);
		return (
			row: number,
			col: number,
			confidence: number,
			box: number[] = [],
			kps: number[] = [],
		) => {
			const i = row * cols + col;
			cls[i] = confidence;
			obj[i] = 1.2;
			boxes.set(box, i * 4);
			points.set(kps, i * 10);
		};
	}
	return { outputs, fine: layer(8), medium: layer(16), coarse: layer(32) };
}

describe("YuNet", () => {
	it("centres the resized RGB image in black and writes unscaled BGR planes", async () => {
		const { input, mapping } = await letterbox({
			width: 2,
			height: 1,
			data: Buffer.from([10, 20, 30, 10, 20, 30]),
		});
		expect(mapping).toEqual({ width: 2, height: 1, scaleX: 320, scaleY: 320, left: 0, top: 160 });
		const pixel = (y: number) => [0, 1, 2].map((c) => input[c * 640 * 640 + y * 640]);
		expect(pixel(159)).toEqual([0, 0, 0]);
		expect(pixel(160)).toEqual([30, 20, 10]);
		expect(pixel(479)).toEqual([30, 20, 10]);
		expect(pixel(480)).toEqual([0, 0, 0]);
	});

	it("undoes both offsets and the half-size scale for boxes and landmarks", async () => {
		const { mapping } = await letterbox(
			{ width: 400, height: 800, data: Buffer.alloc(400 * 800 * 3) },
			true,
		);
		expect(mapping).toEqual({
			width: 400,
			height: 800,
			left: 240,
			top: 160,
			scaleX: 0.4,
			scaleY: 0.4,
		});
		const { medium, outputs } = predictions();
		medium(
			15,
			20,
			0.81,
			[0.5, 0.25, Math.log(2), Math.log(4)],
			[0, 0, 1, 0, 0.5, 0.5, 0.25, 1, 0.75, 1],
		);
		const [face] = decodeFaces(outputs, mapping);
		expect(face?.score).toBeCloseTo(0.9);
		expect(face?.box.x).toBeCloseTo(180);
		expect(face?.box.y).toBeCloseTo(130);
		expect(face?.box.width).toBeCloseTo(80);
		expect(face?.box.height).toBeCloseTo(160);
		expect(face?.landmarks).toEqual([
			{ x: 200, y: 200 },
			{ x: 240, y: 200 },
			{ x: 220, y: 220 },
			{ x: 210, y: 240 },
			{ x: 230, y: 240 },
		]);
	});

	it("keeps the higher score across strides and a distant face", () => {
		const { outputs, fine, medium, coarse } = predictions();
		fine(20, 20, 0.81, [0, 0, Math.log(2), Math.log(2)]);
		medium(10, 10, 1, [0.25, 0, 0, 0]);
		coarse(11, 13, 0.72);
		const faces = decodeFaces(outputs, full, { minSide: 8 });
		expect(faces.map((f) => f.box)).toEqual([
			{ x: 156, y: 152, width: 16, height: 16 },
			{ x: 400, y: 336, width: 32, height: 32 },
		]);
		expect(faces[0]?.score).toBe(1);
	});

	it("suppresses at IoU 8/24 but keeps both boxes at 7/25", () => {
		const { outputs, medium } = predictions();
		medium(6, 6, 1);
		medium(6, 7, 0.81, [-0.5, 0, 0, 0]);
		medium(16, 6, 1);
		medium(16, 7, 0.81, [-7 / 16, 0, 0, 0]);
		expect(decodeFaces(outputs, full, { minSide: 8 }).map((f) => f.box.x)).toEqual([88, 88, 97]);
	});

	it("clips to the original frame, then drops what is under eight pixels whatever is asked", () => {
		const { outputs, fine, medium } = predictions();
		fine(0, 0, 1);
		medium(0, 0, 0.81);
		medium(39, 39, 1, [1, 1, 0, 0]);
		expect(decodeFaces(outputs, full, { minSide: 0 }).map((f) => f.box)).toEqual([
			{ x: 632, y: 632, width: 8, height: 8 },
			{ x: 0, y: 0, width: 8, height: 8 },
		]);
	});

	it("leaves out a face too small to compare unless a smaller one is asked for", () => {
		const { outputs, coarse, medium } = predictions();
		// 32 px wide and tall, the stronger of the two; and 64 px.
		coarse(5, 5, 1);
		medium(20, 20, 0.81, [0, 0, Math.log(4), Math.log(4)]);
		expect(MIN_FACE_SIDE).toBe(40);
		const widths = (faces: ReturnType<typeof decodeFaces>) =>
			faces.map((f) => Math.round(f.box.width));
		expect(widths(decodeFaces(outputs, full))).toEqual([64]);
		expect(widths(decodeFaces(outputs, full, { minSide: 32 }))).toEqual([32, 64]);
		// One side long enough is not enough.
		const tall = predictions();
		tall.medium(20, 20, 1, [0, 0, Math.log(2), Math.log(8)]);
		expect(decodeFaces(tall.outputs, full)).toEqual([]);
		expect(decodeFaces(tall.outputs, full, { minSide: 32 })).toHaveLength(1);
	});

	it("fails closed on incomplete model output", () => {
		expect(() => decodeFaces({}, full)).toThrow(/cls_8/);
	});
});
