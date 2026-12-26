import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const publicDir = join(scriptDir, "..", "public");
const svgPath = join(publicDir, "icon.svg");

async function generateIcons() {
	const svgBuffer = await readFile(svgPath);

	// Standard 192x192 and 512x512 app icons.
	await sharp(svgBuffer, { density: 300 })
		.resize(192, 192)
		.png()
		.toFile(join(publicDir, "icon-192.png"));

	await sharp(svgBuffer, { density: 300 })
		.resize(512, 512)
		.png()
		.toFile(join(publicDir, "icon-512.png"));

	// Maskable 512x512 icon: solid white canvas with mark inset inside the 80% safe zone.
	const maskableInnerSize = 368;
	const innerBuffer = await sharp(svgBuffer, { density: 300 })
		.resize(maskableInnerSize, maskableInnerSize)
		.png()
		.toBuffer();

	await sharp({
		create: {
			width: 512,
			height: 512,
			channels: 3,
			background: "#ffffff",
		},
	})
		.composite([{ input: innerBuffer, gravity: "center" }])
		.flatten({ background: "#ffffff" })
		.png()
		.toFile(join(publicDir, "icon-maskable-512.png"));

	// Apple touch icon: 180x180 opaque PNG on solid white background.
	const appleInnerSize = 156;
	const appleInner = await sharp(svgBuffer, { density: 300 })
		.resize(appleInnerSize, appleInnerSize)
		.png()
		.toBuffer();

	await sharp({
		create: {
			width: 180,
			height: 180,
			channels: 3,
			background: "#ffffff",
		},
	})
		.composite([{ input: appleInner, gravity: "center" }])
		.flatten({ background: "#ffffff" })
		.png()
		.toFile(join(publicDir, "apple-touch-icon.png"));
}

await generateIcons();
