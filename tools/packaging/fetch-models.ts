import { downloadModels, FACE_MODEL_FILES, type ModelFile } from "../../src/server/face/models.ts";
import { AppError } from "../../src/shared/errors.ts";

interface FetchOptions {
	files?: readonly ModelFile[];
	baseUrl?: string;
	fetch?: typeof fetch;
}

function httpsUrl(value: string, base?: string): URL {
	const url = URL.parse(value, base);
	if (url?.protocol !== "https:") {
		throw new AppError("bad_request", "Model downloads require HTTPS");
	}
	return url;
}

export async function fetchModels(dir: string, options: FetchOptions = {}): Promise<void> {
	const files = (options.files ?? FACE_MODEL_FILES).map((file) => ({
		...file,
		url: httpsUrl(file.url, options.baseUrl).href,
	}));
	const request = options.fetch ?? fetch;
	await downloadModels(dir, {
		files,
		signal: AbortSignal.timeout(30 * 60 * 1000),
		// GitHub redirects large files. Check each destination before sending another request.
		async fetch(input, init) {
			let url = httpsUrl(input instanceof Request ? input.url : input.toString());
			for (let redirects = 0; redirects <= 10; redirects++) {
				const response = await request(url, { ...init, redirect: "manual" });
				const location = response.headers.get("location");
				if (!location || ![301, 302, 303, 307, 308].includes(response.status)) return response;
				await response.body?.cancel();
				url = httpsUrl(location, url.href);
			}
			throw new AppError("upstream_failed", "Too many redirects downloading a face model");
		},
	});
}
