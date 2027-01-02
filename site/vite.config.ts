import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import sharp from "sharp";
import { defineConfig } from "vite";
import { ocrAssets } from "../src/build/ocr.ts";
import benchmark from "./src/data/bench.json" with { type: "json" };
import { selectBench } from "./src/data/bench-selection.ts";

const root = import.meta.dirname;
const tables = selectBench(benchmark.rows);
export default defineConfig({
	root,
	base: "/my-network/",
	server: { host: "127.0.0.1", fs: { allow: [resolve(root, "..")] } },
	define: { __BENCH__: JSON.stringify(tables) },
	plugins: [
		react(),
		tailwindcss(),
		ocrAssets(),
		{
			name: "offline-app",
			apply: "build",
			enforce: "post",
			writeBundle(options) {
				const output = options.dir;
				if (!output) throw new Error("No output directory");
				const files = readdirSync(output, { recursive: true, encoding: "utf8" })
					.map((file) => file.replaceAll("\\", "/"))
					.filter(
						(file) =>
							/^(?:index\.html|manifest\.webmanifest|[^/]+\.(?:png|svg)|(?:assets|ocr)\/.+)$/.test(
								file,
							) && file !== "og.png",
					)
					.sort();
				const hash = createHash("sha256");
				const template = readFileSync(resolve(root, "offline.js"), "utf8");
				hash.update(template);
				for (const path of files) hash.update(path).update(readFileSync(resolve(output, path)));
				const version = hash.digest("hex").slice(0, 20);
				const resources = files.map((file) => (file === "index.html" ? "./" : file));
				writeFileSync(
					resolve(output, "sw.js"),
					`const BUILD_ID="${version}", PUBLIC_FILES=${JSON.stringify(resources)};\n${template}`,
				);
			},
		},
		{
			name: "screenshot-preview",
			async generateBundle() {
				const source = await sharp(resolve(root, "public/screens/people-desktop-zh-TW.webp"))
					.resize(1200, 630, { position: "top" })
					.png()
					.toBuffer();
				this.emitFile({ type: "asset", fileName: "og.png", source });
			},
		},
	],
	build: { outDir: resolve(root, "../dist/site"), emptyOutDir: true },
});
