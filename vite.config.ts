import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { ocrAssets } from "./src/build/ocr.ts";

const fromRoot = (relative: string) => fileURLToPath(new URL(relative, import.meta.url));

export default defineConfig({
	root: fromRoot("./src/web"),
	plugins: [react(), tailwindcss(), ocrAssets()],
	build: {
		outDir: fromRoot("./dist/web"),
		emptyOutDir: true,
		rolldownOptions: {
			output: {
				// Libraries change far less often than the app. In chunks of their own they stay cached
				// in the browser across app updates. Only libraries the shell itself loads are grouped,
				// so nothing a lazy screen alone needs moves into the first download.
				codeSplitting: {
					groups: [
						{ name: "react", test: /[\\/]node_modules[\\/](react|react-dom|scheduler)[\\/]/ },
						{ name: "query", test: /[\\/]node_modules[\\/]@tanstack[\\/]/ },
						{ name: "zod", test: /[\\/]node_modules[\\/]zod[\\/]/ },
					],
				},
			},
		},
	},
	server: {
		port: 5173,
		proxy: {
			"/api": "http://127.0.0.1:8787",
		},
	},
});
