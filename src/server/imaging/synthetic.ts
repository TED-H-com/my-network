import sharp from "sharp";
import { AppError } from "../../shared/errors.ts";
import { fullFrameQuad, orderQuad, type Quad, quadArea, scaleQuad } from "../../shared/geometry.ts";
import { loadOpenCv, withCvResources } from "./opencv.ts";

export interface SceneOptions {
	seed: number;
	width?: number;
	height?: number;
	face?: "light" | "dark" | "low-contrast";
	background?: "plain" | "wood" | "texture";
	shadow?: boolean;
	blur?: boolean;
	noise?: boolean;
	gradient?: boolean;
}

type Random = () => number;
const FACE_WIDTH = 1080;
const FACE_HEIGHT = 648;

function generator(seed: number): Random {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let v = Math.imul(state ^ (state >>> 15), state | 1);
		v ^= v + Math.imul(v ^ (v >>> 7), v | 61);
		return ((v ^ (v >>> 14)) >>> 0) / 4294967296;
	};
}

function placement(width: number, height: number, random: Random): Quad {
	// Wide rotations leave less room for a large card. Sample scale from the
	// feasible interval for each pose so that steep angles stay represented.
	for (let attempt = 0; attempt < 100; attempt++) {
		const angle = ((random() * 2 - 1) * 35 * Math.PI) / 180;
		const cos = Math.cos(angle);
		const sin = Math.sin(angle);
		const tiltX = (random() - 0.5) * 0.25;
		const tiltY = (random() - 0.5) * 0.2;
		const aspect = 1.5 + random() * 0.35;
		const projected = fullFrameQuad(2, 2).map(({ x, y }) => {
			const u = x - 1;
			const v = y - 1;
			const z = 1 + tiltX * u + tiltY * v;
			return { x: (u * aspect * cos - v * sin) / z, y: (u * aspect * sin + v * cos) / z };
		});
		const xs = projected.map((p) => p.x);
		const ys = projected.map((p) => p.y);
		const spanX = Math.max(...xs) - Math.min(...xs);
		const spanY = Math.max(...ys) - Math.min(...ys);
		const unit = orderQuad(projected);
		const unitShare = quadArea(unit) / (width * height);
		const fit = 0.99 * Math.min(width / spanX, height / spanY);
		const maximum = Math.min(0.8, fit * fit * unitShare);
		if (maximum < 0.25) continue;
		const scale = Math.sqrt((0.25 + random() * (maximum - 0.25)) / unitShare);
		const dx = (width - scale * spanX) * random() - Math.min(...xs) * scale;
		const dy = (height - scale * spanY) * random() - Math.min(...ys) * scale;
		return orderQuad(scaleQuad(unit, scale).map(({ x, y }) => ({ x: x + dx, y: y + dy })));
	}
	throw new AppError("bad_request", "Cannot fit a card into this frame");
}

async function renderFace(face: SceneOptions["face"]) {
	const paper = face === "dark" ? "#192332" : face === "low-contrast" ? "#c4b7a6" : "#faf8ef";
	const ink = face === "dark" ? "#faf8ef" : "#1d2837";
	const accent = face === "dark" ? "#63d9c0" : "#136958";
	const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${FACE_WIDTH}" height="${FACE_HEIGHT}">
		<rect width="100%" height="100%" fill="${paper}"/>
		<g fill="${accent}">
			<circle cx="888" cy="122" r="58"/>
			<path d="M780 190 L850 70 L920 190Z" fill="${paper}"/>
			<path d="M780 190 L830 105 L880 190Z"/>
			<rect x="76" y="295" width="152" height="10"/>
		</g>
		<g font-family="sans-serif" fill="${ink}">
			<text x="72" y="148" font-size="78" font-weight="bold">Avery Chen</text>
			<text x="76" y="222" font-size="40">Design Director</text>
			<text x="76" y="410" font-size="42" font-weight="bold">Canopy Studio</text>
			<text x="76" y="478" font-size="34">avery@canopy.example</text>
			<text x="76" y="535" font-size="34">+1 202 555 0142</text>
			<text x="692" y="535" font-size="32">canopy.example</text>
		</g>
	</svg>`;
	return sharp(Buffer.from(svg)).ensureAlpha().raw().toBuffer();
}

async function project(face: Buffer, quad: Quad, width: number, height: number, shadow: boolean) {
	const cv = await loadOpenCv();
	return withCvResources((own) => {
		const source = own(cv.matFromArray(FACE_HEIGHT, FACE_WIDTH, cv.CV_8UC4, face));
		const corners = (q: Quad) =>
			own(
				cv.matFromArray(
					4,
					1,
					cv.CV_32FC2,
					q.flatMap(({ x, y }) => [x, y]),
				),
			);
		const map = own(
			cv.getPerspectiveTransform(corners(fullFrameQuad(FACE_WIDTH, FACE_HEIGHT)), corners(quad)),
		);
		const layer = own(new cv.Mat());
		cv.warpPerspective(
			source,
			layer,
			map,
			new cv.Size(width, height),
			cv.INTER_LINEAR,
			cv.BORDER_CONSTANT,
		);
		const alpha = own(new cv.Mat());
		if (shadow) {
			alpha.create(height, width, cv.CV_8UC1);
			const mask = alpha.data;
			const rgba = layer.data;
			for (let i = 0; i < mask.length; i++) mask[i] = rgba[4 * i + 3] ?? 0;
			cv.GaussianBlur(alpha, alpha, new cv.Size(0, 0), Math.max(2, width / 120));
		}
		return { card: Buffer.from(layer.data), shade: shadow ? Buffer.from(alpha.data) : undefined };
	});
}

/** The source face is included as raw RGBA for pixel-level round-trip comparisons. */
export async function generateScene(options: SceneOptions) {
	const { width = 1000, height = 750, seed, face = "light", background = "plain" } = options;
	if (
		![width, height, seed].every(Number.isSafeInteger) ||
		Math.min(width, height) < 32 ||
		width * height > 20_000_000 ||
		Math.max(width, height) >= 32767
	) {
		throw new AppError("bad_request", "Invalid scene dimensions or seed");
	}
	const random = generator(seed);
	const quad = placement(width, height, random);
	const shadow = options.shadow ?? random() < 0.65;
	const blur = options.blur ?? random() < 0.5;
	const noise = options.noise ?? random() < 0.5;
	const gradient = options.gradient ?? random() < 0.5;
	const base =
		face === "low-contrast"
			? [181, 166, 150]
			: background === "wood"
				? [156, 106, 69]
				: [124, 132, 135];
	const direction = random() * 2 * Math.PI;
	const sx = gradient ? 0.35 * Math.cos(direction) : 0;
	const sy = gradient ? 0.35 * Math.sin(direction) : 0;
	const sigma = 0.65 + random() * 1.4;
	const sensor = noise ? 6 + random() * 10 : 0;
	const offset = Math.round(width / 100);
	try {
		const original = await renderFace(face);
		const { card, shade } = await project(original, quad, width, height, shadow);
		const pixels = Buffer.alloc(width * height * 3);
		for (let y = 0; y < height; y++) {
			for (let x = 0; x < width; x++) {
				const i = y * width + x;
				const light = 1 + sx * (x / width - 0.5) + sy * (y / height - 0.5);
				let grain = 0;
				if (background === "wood") {
					const t = (250 * y) / height + 6 * Math.sin((x / width) * 4 + (y / height) * 5);
					grain = 12 * Math.sin(t) + 6 * Math.sin(3.7 * t) + (random() - 0.5) * 12;
				} else if (background === "texture") {
					grain = (random() + random() - 1) * 66;
				}
				const occlusion =
					shade && x >= offset && y >= offset ? (shade[i - offset * (width + 1)] ?? 0) / 255 : 0;
				const visible = (1 - (card[4 * i + 3] ?? 0) / 255) * (1 - 0.42 * occlusion);
				const error = sensor ? (random() + random() + random() - 1.5) * 2 * sensor : 0;
				for (let c = 0; c < 3; c++) {
					const desk = ((base[c] ?? 0) + grain) * visible;
					const value = (desk + (card[4 * i + c] ?? 0)) * light + error;
					pixels[i * 3 + c] = Math.max(0, Math.min(255, Math.round(value)));
				}
			}
		}
		const photo = sharp(pixels, { raw: { width, height, channels: 3 } });
		if (blur) photo.blur(sigma);
		const image = await photo.jpeg({ quality: 88 }).toBuffer();
		return {
			image,
			quad,
			width,
			height,
			face: { data: original, width: FACE_WIDTH, height: FACE_HEIGHT, channels: 4 as const },
		};
	} catch (cause) {
		throw new AppError("internal", "Could not render the synthetic scene", { cause });
	}
}
