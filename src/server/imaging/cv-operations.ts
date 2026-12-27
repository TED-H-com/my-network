import { badRequest } from "../../shared/errors.ts";
import { fullFrameQuad, type Quad } from "../../shared/geometry.ts";
import { detect } from "./cv-detect.ts";
import { withCvResources } from "./opencv.ts";
import type { Cv } from "./opencv-worker.ts";
import type { Operation, Results } from "./protocol.ts";

export function runOperation(cv: Cv, operation: Operation): Results[keyof Results] {
	return withCvResources((own) => {
		if (operation.kind === "warmup") {
			// Exercise the allocator and report the size of the live WASM heap.
			return own(new cv.Mat(1, 1, cv.CV_8UC1)).data.buffer.byteLength;
		}
		const { width, height, data } = operation;
		const channels = operation.kind === "project" ? 4 : operation.kind === "align" ? 1 : 3;
		if (width * height * channels !== data.length) {
			throw badRequest("Invalid pixel buffer", { width, height, channels });
		}
		const type = channels === 4 ? cv.CV_8UC4 : channels === 1 ? cv.CV_8UC1 : cv.CV_8UC3;
		const src = own(cv.matFromArray(height, width, type, data));
		if (operation.kind === "detect") return detect(cv, src);

		// Copy out of the WASM heap before deleting the Mat. The resulting buffer
		// belongs to the recipient and is transferred without another copy.
		const dst = own(new cv.Mat());
		if (operation.kind === "align") {
			const map = own(cv.matFromArray(2, 3, cv.CV_64F, operation.transform));
			cv.warpAffine(
				src,
				dst,
				map,
				new cv.Size(operation.side, operation.side),
				cv.INTER_LINEAR,
				cv.BORDER_REPLICATE,
			);
			return dst.data.slice();
		}

		const { quad, output } = operation;
		const corners = (q: Quad) =>
			own(
				cv.matFromArray(
					4,
					1,
					cv.CV_32FC2,
					q.flatMap(({ x, y }) => [x, y]),
				),
			);
		const flatten = operation.kind === "warp";
		const from = flatten ? quad : fullFrameQuad(width, height);
		const to = flatten ? fullFrameQuad(output.width, output.height) : quad;
		const map = own(cv.getPerspectiveTransform(corners(from), corners(to)));
		cv.warpPerspective(
			src,
			dst,
			map,
			new cv.Size(output.width, output.height),
			cv.INTER_LINEAR,
			flatten ? cv.BORDER_REPLICATE : cv.BORDER_CONSTANT,
		);
		if (flatten) return dst.data.slice();

		// Project a synthetic card onto a desk, optionally casting a soft shadow.
		const card = dst.data.slice();
		if (!operation.shadow) return { face: data, card };
		const alpha = own(new cv.Mat(output.height, output.width, cv.CV_8UC1));
		const mask = alpha.data;
		for (let i = 0; i < mask.length; i++) mask[i] = card[4 * i + 3] ?? 0;
		cv.GaussianBlur(alpha, alpha, new cv.Size(0, 0), Math.max(2, output.width / 120));
		return { face: data, card, shade: alpha.data.slice() };
	});
}
