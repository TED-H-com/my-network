import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import sharp from "sharp";
import { z } from "zod";
import { AppError, badRequest } from "../../src/shared/errors.ts";
import { UI_LANGUAGES } from "../../src/shared/vocab.ts";
import { type Screen, type Shot, screens } from "../src/data/screens.ts";

const {
	values: { from },
} = parseArgs({ options: { from: { type: "string" } } });
if (!from) throw badRequest("Pass --from <showcase directory>");
const index = z
	.array(
		z.object({
			screen: z.string(),
			language: z.enum(UI_LANGUAGES),
			width: z.number(),
			file: z.string().regex(/^[\w-]+\.png$/),
		}),
	)
	.parse(JSON.parse(await readFile(join(from, "index.json"), "utf8")));
const site = resolve(import.meta.dirname, "..");
const output = join(site, "public/screens");
const docs = resolve(site, "../docs/screenshots");
const manifest: Shot[] = [];
const files = new Map<string, Uint8Array>();
for (const language of UI_LANGUAGES) {
	for (const screen of Object.keys(screens) as Screen[]) {
		const device = screens[screen];
		const phone = device === "phone";
		const width = phone ? 390 : 1440;
		const viewport = phone ? 844 : 900;
		const entry = index.find(
			(e) => e.screen === screen && e.language === language && e.width === width,
		);
		if (!entry) throw badRequest(`Missing ${language} ${screen} at ${width}`);
		const source = sharp(join(from, entry.file));
		const info = await source.metadata();
		const scale = info.width / width;
		if ((scale !== 1 && scale !== 2) || info.height < viewport * scale)
			throw badRequest(`Unexpected dimensions for ${entry.file}`);
		const height = phone ? Math.min(Math.floor(info.height / scale), viewport * 2.5) : viewport;
		const file = `${screen}-${device}-${language}.webp`;
		const crop = (h: number) =>
			source
				.clone()
				.extract({ left: 0, top: 0, width: info.width, height: h * scale })
				.webp({ quality: 80 })
				.toBuffer();
		const image = await crop(height);
		files.set(join(output, file), image);
		manifest.push({ screen, device, language, file, width, height });
		if (["person", "digital-card", "cards", "people"].includes(screen)) {
			files.set(
				join(docs, entry.file.replace(/\.png$/, ".webp")),
				height === viewport ? image : await crop(viewport),
			);
		}
	}
}
files.set(
	join(site, "src/data/screens.json"),
	new TextEncoder().encode(`${JSON.stringify(manifest, null, 2)}\n`),
);
const total = Array.from(files.values()).reduce((n, data) => n + data.byteLength, 0);
if (total > 6_000_000)
	throw new AppError("payload_too_large", `Screenshots exceed budget (${total} bytes)`);
await mkdir(output, { recursive: true });
await mkdir(docs, { recursive: true });
for (const [path, data] of files) await writeFile(path, data);
process.stdout.write(`${files.size} files, ${total} bytes\n`);
