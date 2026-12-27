// This assertion needs live WASM objects, which cannot cross the worker boundary.
import assert from "node:assert/strict";
import { withCvResources } from "../../src/server/imaging/opencv.ts";
import { loadOpenCv } from "../../src/server/imaging/opencv-worker.ts";

const first = loadOpenCv();
assert.equal(loadOpenCv(), first);
const cv = await first;
const mat = new cv.Mat();
assert.throws(
	() =>
		withCvResources((own) => {
			own(mat);
			throw new Error("interrupted");
		}),
	/interrupted/,
);
assert.equal(mat.isDeleted(), true);
