import { createRequire } from "node:module";
import { isMainThread, parentPort } from "node:worker_threads";
import type * as cv from "@techstark/opencv-js";
import { AppError, toErrorBody } from "../../shared/errors.ts";

import { runOperation } from "./cv-operations.ts";
import type { Reply, Request } from "./protocol.ts";

export type Mat = cv.Mat;
export type Cv = typeof cv;
if (isMainThread) throw new AppError("internal", "OpenCV requires a worker thread");
type Module = Cv & {
	then?: (ready: (runtime: Cv) => void, reject: (cause: unknown) => void) => void;
};

let loading: Promise<Cv> | undefined;

export function loadOpenCv(): Promise<Cv> {
	loading ??= new Promise<Cv>((resolve, reject) => {
		const module: Module = createRequire(import.meta.url)("@techstark/opencv-js");
		function ready(runtime: Cv) {
			// Emscripten 4.12 passes its own thenable to the callback. Hide "then" on
			// our view so Promise resolution won't recurse or change other consumers.
			resolve(
				new Proxy(runtime, {
					get(target, key) {
						return key === "then" ? undefined : Reflect.get(target, key);
					},
				}),
			);
		}
		if (typeof module.then === "function") {
			module.then(ready, reject);
		} else if (typeof module.Mat === "function") {
			ready(module);
		} else {
			const previous = module.onRuntimeInitialized;
			module.onRuntimeInitialized = () => {
				try {
					previous?.call(module);
					ready(module);
				} catch (cause) {
					reject(cause);
				}
			};
		}
	}).catch((cause: unknown) => {
		throw new AppError("internal", "OpenCV could not be initialized", { cause });
	});
	return loading;
}

if (import.meta.main && parentPort) {
	const port = parentPort;
	const cv = await loadOpenCv();
	port.on("message", ({ id, operation }: Request) => {
		try {
			const result = runOperation(cv, operation);
			const transfer =
				result instanceof Uint8Array
					? [result]
					: result && typeof result === "object" && "card" in result
						? [result.face, result.card, ...(result.shade ? [result.shade] : [])]
						: [];
			port.postMessage(
				{ id, result } satisfies Reply,
				transfer.map((data) => data.buffer as ArrayBuffer),
			);
		} catch (cause) {
			const error =
				cause instanceof AppError
					? cause
					: new AppError("internal", "Could not process the card image", { cause });
			port.postMessage({ id, ...toErrorBody(error) } satisfies Reply);
		}
	});
}
