import { createRequire } from "node:module";
import type * as cv from "@techstark/opencv-js";
import { AppError } from "../../shared/errors.ts";

type Runtime = typeof cv;
type Module = Runtime & {
	then?: (ready: (runtime: Runtime) => void, reject: (cause: unknown) => void) => void;
};

let loading: Promise<Runtime> | undefined;

export function loadOpenCv(): Promise<Runtime> {
	loading ??= new Promise<Runtime>((resolve, reject) => {
		const module: Module = createRequire(import.meta.url)("@techstark/opencv-js");
		function ready(runtime: Runtime) {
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

interface Resource {
	delete(): void;
}

/** Keep WASM handles local to a synchronous operation, even if a later allocation fails. */
export function withCvResources<T>(work: (own: <R extends Resource>(value: R) => R) => T): T {
	const handles: Resource[] = [];
	try {
		return work((value) => {
			handles.push(value);
			return value;
		});
	} finally {
		for (const handle of handles.reverse()) handle.delete();
	}
}
