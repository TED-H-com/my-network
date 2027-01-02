import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Plugin } from "vite";

// Both applications serve the exact same pinned worker, WebAssembly and language files.
// No runtime CDN or module resolution against the user's filesystem.
export function ocrAssets(): Plugin {
	const files = new Map<string, string>();
	function add(name: string, file: string) {
		files.set(`ocr/${name}`, resolve(import.meta.dirname, "../../node_modules", file));
	}
	add("worker.min.js", "tesseract.js/dist/worker.min.js");
	add("worker.min.js.LICENSE.txt", "tesseract.js/dist/worker.min.js.LICENSE.txt");
	add("LICENSE-ZXing.txt", "zxing-wasm/LICENSE");
	add("LICENSE.txt", "tesseract.js-core/LICENSE");
	for (const arch of ["", "-simd", "-relaxedsimd"]) {
		const file = `tesseract-core${arch}-lstm.wasm.js`;
		add(file, `tesseract.js-core/${file}`);
	}
	for (const lang of ["eng", "chi_tra", "chi_sim"]) {
		const file = `${lang}.traineddata.gz`;
		add(file, `@tesseract.js-data/${lang}/4.0.0_best_int/${file}`);
	}
	return {
		name: "ocr-assets",
		configureServer(server) {
			server.middlewares.use((req, res, next) => {
				const path = (req.url ?? "").split("?")[0] ?? "";
				const file = files.get(path.slice(server.config.base.length));
				if (!file) return next();
				res.setHeader(
					"Content-Type",
					file.endsWith(".js") ? "text/javascript" : "application/octet-stream",
				);
				res.end(readFileSync(file));
			});
		},
		generateBundle() {
			for (const [fileName, path] of files)
				this.emitFile({ type: "asset", fileName, source: readFileSync(path) });
		},
	};
}
