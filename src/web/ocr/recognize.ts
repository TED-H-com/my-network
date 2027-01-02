import { createWorker, OEM, PSM } from "tesseract.js";

export async function readPrint(
	images: Blob[],
	progress: (value: number) => void,
	signal?: AbortSignal,
) {
	signal?.throwIfAborted();
	const path = new URL(`${import.meta.env.BASE_URL}ocr/`, location.origin).href;
	let index = 0;
	let stopped = false;
	let worker: Awaited<ReturnType<typeof createWorker>> | undefined;
	let cancel: (() => void) | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;
	async function run(fail: (reason: unknown) => void) {
		const reader = await createWorker(["eng", "chi_tra", "chi_sim"], OEM.LSTM_ONLY, {
			workerPath: `${path}worker.min.js`,
			workerBlobURL: false,
			corePath: path,
			langPath: path,
			cacheMethod: "none",
			logger: ({ status, progress: part }) => {
				if (stopped) return;
				if (status === "loading language traineddata") progress(0.04 + part * 0.21);
				if (status === "recognizing text") progress(0.3 + (0.7 * (index + part)) / images.length);
			},
			errorHandler: fail,
		});
		if (stopped) {
			await reader.terminate();
			return "";
		}
		worker = reader;
		await reader.setParameters({ tessedit_pageseg_mode: PSM.SPARSE_TEXT, user_defined_dpi: "300" });
		const parts: string[] = [];
		for (const image of images) {
			const { data } = await reader.recognize(image);
			parts.push(data.text.trim());
			index++;
		}
		return parts.join("\n").trim();
	}
	try {
		// A worker exception during language initialization can leave createWorker pending.
		return await new Promise<string>((resolve, reject) => {
			cancel = () => reject(signal?.reason);
			signal?.addEventListener("abort", cancel, { once: true });
			timer = setTimeout(() => reject(new Error("Recognition timed out")), 120000);
			run(reject).then(resolve, reject);
		});
	} finally {
		stopped = true;
		clearTimeout(timer);
		if (cancel) signal?.removeEventListener("abort", cancel);
		await worker?.terminate();
	}
}
