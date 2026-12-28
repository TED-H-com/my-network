import { expect, it } from "vitest";
import { fullFrameQuad } from "../../shared/geometry.ts";
import { generateScene } from "./synthetic.ts";
import { warpCard } from "./warp.ts";

it("rejects a narrow scene where no pose can cover a quarter of the frame", async () => {
	await expect(generateScene({ width: 32, height: 1024, seed: 1 })).rejects.toMatchObject({
		code: "bad_request",
		message: "Cannot fit a card into this frame",
	});
});

it.each([
	[10000, 8001],
	[32767, 100],
])("rejects a %i by %i output before decoding the source", async (width, height) => {
	await expect(
		warpCard(new Uint8Array(), fullFrameQuad(width, height), { maxSide: width }),
	).rejects.toMatchObject({
		code: "bad_request",
		message: "Crop exceeds the image size limit",
	});
});
