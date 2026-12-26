import sharp from "sharp";
import { loadOpenCv, withCvResources } from "../../src/server/imaging/opencv.ts";
import { generateScene } from "../../src/server/imaging/synthetic.ts";
import { estimateTextWidth } from "../../src/shared/cardsvg.ts";
import { AppError } from "../../src/shared/errors.ts";
import { fullFrameQuad, type Quad } from "../../src/shared/geometry.ts";
import type { SeedCard } from "./network.ts";

const palettes = [
	["#f4fafb", "#143454", "#00777e"],
	["#112d4a", "#f5f7ff", "#78e6d6"],
	["#f7f5ee", "#2a3644", "#855420"],
	["#ffebe3", "#522435", "#b13533"],
	["#393553", "#faf3e5", "#ffba8e"],
	["#fffdf7", "#292d42", "#b0312f"],
] as const;

function artwork({ reading, design }: SeedCard, script: "local" | "latin") {
	const role = reading.identities[0];
	const title = role?.titles[0];
	if (!role || !title) throw new AppError("internal", "Card needs a printed role");
	const [paper, ink, accent] = palettes[design % palettes.length] ?? palettes[0];
	const centered = design % 3 === 2;
	const right = design % 3 === 1;
	const x = centered ? 540 : 78;
	const anchor = centered ? "middle" : "start";
	function line(text: string, y: number, size: number, color: string = ink, bold = false) {
		const fit = Math.min(size, 850 / estimateTextWidth(text, 1));
		const escaped = text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
		return `<text x="${x}" y="${y}" font-size="${fit}" fill="${color}" font-weight="${bold ? 700 : 400}" text-anchor="${anchor}">${escaped}</text>`;
	}
	const logo =
		design % 3 === 0
			? '<path d="M0 65L42 0l10 38L90 8 62 80z"/><circle cx="15" cy="18" r="10"/>'
			: right
				? '<path d="M0 0h84L42 42z M0 22l42 42 42-42v22L42 86 0 44z"/>'
				: '<circle cx="42" cy="42" r="42"/><path d="M0 42L42 12 84 42 42 32Z" fill="' +
					paper +
					'"/>';
	const contacts = role.contacts.map((c) =>
		c.kind === "address" && script === "latin" ? c.valueLatin : c.value,
	);
	const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1080" height="648">
		<rect width="1080" height="648" fill="${paper}"/>
		<g fill="${accent}" transform="translate(${centered ? 508 : 909} ${centered ? 45 : 65}) scale(${centered ? 0.76 : 1})">${logo}</g>
		${right ? `<path d="M820 648l260-260v260z" fill="${accent}" opacity=".25"/><path d="M944 648l136-136v136z" fill="${accent}"/>` : centered ? "" : `<path d="M0 648V596Q350 670 680 596T1080 562V648Z" fill="${accent}" opacity=".14"/>`}
		<g font-family="Noto ${centered ? "Serif" : "Sans"} CJK ${reading.languages.includes("ja") ? "JP" : "TC"},sans-serif">
			${line(role.organization[script], centered ? 171 : 112, 39, accent, true)}
			${line(reading.person.name[script], centered ? 287 : 269, 80, ink, true)}
			${line([role.department[script], title[script]].join("   /   "), centered ? 353 : 338, 36)}
			<path d="M${centered ? 488 : 78} 399h104" stroke="${accent}" stroke-width="6"/>
			${contacts.map((c, i) => line(c, 467 + i * 53, 32)).join("")}
		</g>
	</svg>`;
	return sharp(Buffer.from(svg)).jpeg({ quality: 96 }).toBuffer();
}

// generateScene supplies the desk, pose and shadow but has a fixed example face.
// Cover its entire paper rectangle with our own print, including the antialiased edge.
async function onDesk(front: Buffer, seed: number) {
	const { width, height, image, quad, face } = await generateScene({
		width: 1600,
		height: 1200,
		seed,
		background: "wood",
		shadow: true,
		blur: false,
		noise: false,
		gradient: true,
	});
	const pixels = await sharp(front).ensureAlpha().raw().toBuffer();
	const cv = await loadOpenCv();
	const layer = withCvResources((own) => {
		const corners = (q: Quad) =>
			own(
				cv.matFromArray(
					4,
					1,
					cv.CV_32FC2,
					q.flatMap(({ x, y }) => [x, y]),
				),
			);
		const source = own(cv.matFromArray(face.height, face.width, cv.CV_8UC4, pixels));
		const map = own(
			cv.getPerspectiveTransform(corners(fullFrameQuad(face.width, face.height)), corners(quad)),
		);
		const out = own(new cv.Mat());
		cv.warpPerspective(
			source,
			out,
			map,
			new cv.Size(width, height),
			cv.INTER_LINEAR,
			cv.BORDER_CONSTANT,
		);
		return Buffer.from(out.data);
	});
	return sharp(image)
		.composite([{ input: layer, raw: { width, height, channels: 4 } }])
		.jpeg({ quality: 94 })
		.toBuffer();
}

export async function renderCard(card: SeedCard) {
	const { local, latin } = card.reading.person.name;
	const print = await artwork(card, local ? "local" : "latin");
	return {
		front: card.desk ? await onDesk(print, card.design + 1) : print,
		back: local && latin ? await artwork(card, "latin") : null,
	};
}
