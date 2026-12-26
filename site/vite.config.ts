import { resolve } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import sharp from "sharp";
import { defineConfig } from "vite";
import benchmark from "./src/data/bench.json" with { type: "json" };
import { selectBench } from "./src/data/bench-selection.ts";

const root = import.meta.dirname;
const { environment, notes, rows } = benchmark;
const tables = selectBench(rows);
export default defineConfig({
	root,
	base: "/my-network/",
	server: { host: "127.0.0.1", fs: { allow: [resolve(root, "..")] } },
	define: { __BENCH__: JSON.stringify({ environment, notes, tables }) },
	plugins: [
		react(),
		tailwindcss(),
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
