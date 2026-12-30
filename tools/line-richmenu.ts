// Run with node tools/line-richmenu.ts. Requires fontconfig and the open-licensed
// Noto Sans CJK TC Bold (Debian fonts-noto-cjk). No fonts are needed to serve these PNGs.
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import sharp from "sharp";
import { columns, menuImage, menuSize } from "../src/server/line/richmenu-layout.ts";
import { UI_LANGUAGES, type UiLanguage } from "../src/shared/vocab.ts";

const font = "Noto Sans CJK TC";
const match = spawnSync("fc-match", ["-f", "%{family}:%{style}", `${font}:bold`], {
	encoding: "utf8",
});
if (match.stdout !== `${font}:Bold`)
	throw new Error(
		`Install fontconfig and ${font} Bold (fonts-noto-cjk) before drawing the LINE menus.`,
	);

const icons = {
	"/capture": `<rect x="-166" y="-110" width="332" height="220" rx="32"/>
		<path d="M-57 0H57 M0 -57V57"/>`,
	"/cards": `<path d="M-128 -77v-16q0-31 31-31h234q31 0 31 31V47q0 30-30 30h-16"/>
		<rect x="-168" y="-53" width="268" height="178" rx="27"/>
		<path d="M-112 13H44 M-112 63H-24"/>`,
	"/people": `<circle cx="-46" cy="-58" r="65"/>
		<path d="M-168 114c14-116 230-116 244 0 M66 -115a61 61 0 0 1 0 116 M106 40q56 18 62 74"/>`,
};

function drawing(language: UiLanguage) {
	return `<svg xmlns="http://www.w3.org/2000/svg" width="${menuSize.width}" height="${menuSize.height}">
	${columns
		.map(({ path, x, width, ...labels }) => {
			const ink = x === 0 ? "#ffffff" : "#1e3a8a";
			const fill = x === 0 ? "#2347b0" : "#eff4ff";
			return `<rect x="${x}" width="${width}" height="${menuSize.height}" fill="${fill}"/>
			<g transform="translate(${x + width / 2} 308)">
				<g stroke="${ink}" fill="none" stroke-width="28" stroke-linecap="round" stroke-linejoin="round">${icons[path]}</g>
				<text y="340" font-family="${font}" font-size="128" font-weight="700" fill="${ink}" text-anchor="middle">${labels[language]}</text>
			</g>`;
		})
		.join("")}
	<path d="M${columns[2].x} 106V737" stroke="#bfd3fe" stroke-width="7"/>
	</svg>`;
}

for (const language of UI_LANGUAGES)
	await sharp(Buffer.from(drawing(language)))
		.flatten()
		.png()
		.toFile(fileURLToPath(menuImage(language)));
