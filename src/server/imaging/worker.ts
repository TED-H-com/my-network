import { extname } from "node:path";
import { Worker } from "node:worker_threads";
import { AppError } from "../../shared/errors.ts";
import type { Operation, Reply, Request, Results } from "./protocol.ts";

interface Pending extends Request {
	resolve(value: Results[keyof Results]): void;
	reject(error: AppError): void;
}

interface WorkerOptions {
	timeoutMs?: number;
	/** Tests can start a worker that exits or stops responding. */
	spawn?: (entry: URL) => Worker;
}

const entry = new URL(`./opencv-worker${extname(import.meta.filename)}`, import.meta.url);

/** One active call at a time. Queued calls get their full deadline once dispatched. */
export function createImagingWorker(options: WorkerOptions = {}) {
	const queue: Pending[] = [];
	let nextId = 0;
	let worker: Worker | undefined;
	let timer: NodeJS.Timeout | undefined;
	let closed = false;
	let terminating: Promise<number> | undefined;

	function stop(error: AppError) {
		clearTimeout(timer);
		const current = worker;
		worker = undefined;
		for (const pending of queue.splice(0)) pending.reject(error);
		if (current) terminating = current.terminate();
	}

	function start() {
		const current = options.spawn ? options.spawn(entry) : new Worker(entry);
		worker = current;
		// An old thread's exit can arrive after a replacement has started.
		const failed = (cause: unknown) => {
			if (worker === current) stop(new AppError("internal", "Imaging worker stopped", { cause }));
		};
		current.on("error", failed);
		current.on("messageerror", failed);
		current.on("exit", failed);
		current.on("message", (reply: Reply) => {
			if (worker !== current) return;
			const pending = queue[0];
			if (!pending || pending.id !== reply.id) {
				stop(new AppError("internal", "Unexpected imaging worker response"));
				return;
			}
			clearTimeout(timer);
			if ("error" in reply) {
				const { code, message, ...options } = reply.error;
				const error = new AppError(code, message, options);
				if (pending.operation.kind === "warmup") {
					stop(error);
					return;
				}
				pending.reject(error);
			} else {
				pending.resolve(reply.result);
			}
			queue.shift();
			dispatch();
		});
		return current;
	}

	function dispatch() {
		const pending = queue[0];
		if (!pending) {
			// An idle worker must not keep a standalone CLI or benchmark alive.
			worker?.unref();
			return;
		}
		try {
			const current = worker ?? start();
			current.ref();
			const { id, operation } = pending;
			current.postMessage(
				{ id, operation } satisfies Request,
				"data" in operation ? [operation.data.buffer as ArrayBuffer] : [],
			);
			timer = setTimeout(() => {
				stop(new AppError("internal", "Imaging worker timed out"));
			}, options.timeoutMs ?? 60_000);
		} catch (cause) {
			stop(new AppError("internal", "Could not start imaging work", { cause }));
		}
	}

	function run<T extends Operation>(operation: T): Promise<Results[T["kind"]]> {
		return new Promise((resolve, reject) => {
			if (closed) {
				reject(new AppError("internal", "Imaging worker closed"));
				return;
			}
			queue.push({
				id: ++nextId,
				operation,
				resolve: (result) => resolve(result as Results[T["kind"]]),
				reject,
			});
			if (queue.length === 1) dispatch();
		});
	}

	return {
		run,
		get closed() {
			return closed;
		},
		warmUp: () => run({ kind: "warmup" }),
		async close() {
			closed = true;
			stop(new AppError("internal", "Imaging worker closed"));
			await terminating;
		},
	};
}

export type ImagingWorker = ReturnType<typeof createImagingWorker>;

// Standalone imaging functions and tools have no application runtime to own their worker.
export const standaloneWorker = createImagingWorker();
