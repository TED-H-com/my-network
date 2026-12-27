import type { FaceModelStatus } from "../../shared/api.ts";
import { AppError } from "../../shared/errors.ts";
import { describeFailure, formatFailure } from "../../shared/failure.ts";
import type { FaceModelMode } from "../../shared/vocab.ts";
import type { Logger } from "../log.ts";
import { createFaceEngine } from "./engine.ts";
import { checkModels, downloadModels, FACE_MODEL_FILES, type ModelFile } from "./models.ts";
import type { FaceEngine } from "./types.ts";

/**
 * Sees to it that the face engine is there when it can be, without holding anything up when it
 * cannot. The server starts and takes cards with or without the models; faces found later are
 * looked for in everything stored before.
 *
 * - `auto`: the models are used when installed and fetched in the background when not.
 * - `manual`: used when installed, never fetched unless the owner asks.
 * - `off`: no face features, and the model folder is not touched.
 */
export interface FaceProvision {
	/** The engine, once the models are loaded. Null before, and always null when switched off. */
	readonly engine: FaceEngine | null;
	status(): FaceModelStatus;
	/** Loads the models when they are installed. Never downloads. Returns the engine or null. */
	load(): Promise<FaceEngine | null>;
	/**
	 * Fetches what is missing or damaged, then loads. For the owner's own request, in either
	 * mode but `off`. One download at a time: a second call joins the first.
	 */
	install(): Promise<FaceEngine>;
	/** In `auto` mode: installs without being waited for, and tries again later after a failure. */
	installInBackground(): void;
	/** Calls `listener` whenever `status()` would answer differently. Returns the way to stop. */
	onChange(listener: () => void): () => void;
	/**
	 * Calls `listener` with each engine that becomes available after this call, however it came:
	 * fetched in the background, installed on request, or found on a later `load()`. Photos
	 * stored while there was none can then be looked at. Returns the way to stop.
	 */
	onReady(listener: (engine: FaceEngine) => void): () => void;
	/** Stops a download in progress and releases the models. */
	close(): Promise<void>;
}

export interface FaceProvisionOptions {
	modelDir: string;
	mode: FaceModelMode;
	log: Logger;
	/** Pauses before each further background attempt. Default: one, five and thirty minutes. */
	retryDelaysMs?: readonly number[];
	/** Longest one download may take. Default thirty minutes. */
	downloadTimeoutMs?: number;
	/** The files that make up the engine. Tests install small ones. */
	files?: readonly ModelFile[];
	createEngine?: (options: { modelDir: string }) => Promise<FaceEngine>;
	download?: typeof downloadModels;
}

const DEFAULT_RETRY_DELAYS_MS = [60_000, 300_000, 1_800_000];
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 1_800_000;

interface Listeners<T> {
	add(listener: (value: T) => void): () => void;
	tell(value: T): void;
}

/** Whoever listens must not be able to stop the models from loading, so failures are only logged. */
function createListeners<T>(log: Logger, what: string): Listeners<T> {
	const all = new Set<(value: T) => void>();
	return {
		add(listener) {
			all.add(listener);
			return () => {
				all.delete(listener);
			};
		},
		tell(value) {
			for (const listener of [...all]) {
				try {
					listener(value);
				} catch (error) {
					log.warn(`a listener for ${what} failed`, { error });
				}
			}
		},
	};
}

export function createFaceProvision(options: FaceProvisionOptions): FaceProvision {
	const { modelDir, mode, log } = options;
	const files = options.files ?? FACE_MODEL_FILES;
	const createEngine = options.createEngine ?? createFaceEngine;
	const download = options.download ?? downloadModels;
	const retryDelays = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
	const total = files.reduce((sum, file) => sum + file.bytes, 0);

	let engine: FaceEngine | null = null;
	let state: FaceModelStatus["state"] = mode === "off" ? "off" : "missing";
	let progress: FaceModelStatus["progress"] = null;
	let error: string | null = null;
	let loading: Promise<FaceEngine | null> | null = null;
	let installing: Promise<FaceEngine> | null = null;
	let retry: ReturnType<typeof setTimeout> | null = null;
	let closed = false;
	const shutdown = new AbortController();
	const changed = createListeners<void>(log, "the state of the face models");
	const ready = createListeners<FaceEngine>(log, "the arrival of the face models");

	function set(next: FaceModelStatus["state"], failure: string | null = null): void {
		state = next;
		error = failure;
		if (next !== "downloading") progress = null;
		changed.tell();
	}

	/**
	 * Takes a freshly built engine into use. One that finished loading after `close()` is
	 * released, not handed out; so is a second one built while the first was being built.
	 */
	async function adopt(created: FaceEngine): Promise<FaceEngine> {
		if (closed) {
			await created.close();
			throw new AppError("internal", "The face engine was closed while it was loading");
		}
		if (engine !== null) {
			await created.close();
			return engine;
		}
		engine = created;
		set("ready");
		ready.tell(created);
		return created;
	}

	function load(): Promise<FaceEngine | null> {
		if (mode === "off" || closed) return Promise.resolve(null);
		if (engine !== null) return Promise.resolve(engine);
		loading ??= (async () => {
			try {
				// Sizes only: the engine verifies the contents itself, once.
				const found = await checkModels(modelDir, files, false);
				if (found.missing.length + found.damaged.length > 0) {
					if (state !== "downloading") set("missing");
					return null;
				}
				return await adopt(await createEngine({ modelDir }));
			} catch (cause) {
				if (closed) return null;
				set("failed", formatFailure(describeFailure(cause)));
				log.warn("the face models could not be loaded", { modelDir, error: cause });
				return null;
			} finally {
				loading = null;
			}
		})();
		return loading;
	}

	async function fetchAndLoad(): Promise<FaceEngine> {
		// Whatever is being loaded finishes first: it may be all that was needed.
		const loaded = await load();
		if (loaded !== null) return loaded;
		if (closed) throw new AppError("internal", "The face engine is closed");

		const installed = await checkModels(modelDir, files);
		const kept = installed.present.reduce((sum, file) => sum + file.bytes, 0);
		const received = new Map<string, number>();
		let percent = -1;
		progress = { received: kept, total };
		set("downloading");
		await download(modelDir, {
			files,
			signal: AbortSignal.any([
				shutdown.signal,
				AbortSignal.timeout(options.downloadTimeoutMs ?? DEFAULT_DOWNLOAD_TIMEOUT_MS),
			]),
			onProgress(file, bytes) {
				received.set(file.name, bytes);
				let sum = kept;
				for (const value of received.values()) sum += value;
				progress = { received: sum, total };
				// Told once per percent, not once per chunk.
				const now = total === 0 ? 100 : Math.floor((sum / total) * 100);
				if (now !== percent) {
					percent = now;
					changed.tell();
				}
			},
		});
		return adopt(await createEngine({ modelDir }));
	}

	function install(): Promise<FaceEngine> {
		if (mode === "off") {
			return Promise.reject(
				new AppError(
					"not_configured",
					"Face features are switched off (MYNETWORK_FACE_MODELS=off)",
				),
			);
		}
		if (closed) return Promise.reject(new AppError("internal", "The face engine is closed"));
		if (engine !== null) return Promise.resolve(engine);
		installing ??= fetchAndLoad()
			.then((created) => {
				log.info("the face models are installed", { modelDir, model: created.model });
				return created;
			})
			.catch((cause: unknown) => {
				if (!closed) set("failed", formatFailure(describeFailure(cause)));
				throw cause;
			})
			.finally(() => {
				installing = null;
			});
		return installing;
	}

	function attempt(number: number): void {
		install().catch((cause: unknown) => {
			if (closed) return;
			const delay = retryDelays[number];
			log.warn("the face models could not be fetched", {
				modelDir,
				error: cause,
				nextAttemptInSeconds: delay === undefined ? null : Math.round(delay / 1000),
			});
			if (delay === undefined) return;
			retry = setTimeout(() => {
				retry = null;
				attempt(number + 1);
			}, delay);
			retry.unref();
		});
	}

	return {
		get engine() {
			return engine;
		},
		status() {
			return { state, mode, model: engine?.model ?? null, modelDir, progress, error };
		},
		load,
		install,
		installInBackground() {
			if (mode !== "auto" || closed || engine !== null || installing !== null || retry !== null) {
				return;
			}
			attempt(0);
		},
		onChange: (listener) => changed.add(listener),
		onReady: (listener) => ready.add(listener),
		async close() {
			closed = true;
			if (retry !== null) clearTimeout(retry);
			retry = null;
			shutdown.abort(new AppError("internal", "The server is stopping"));
			await loading;
			await installing?.catch(() => undefined);
			const current = engine;
			engine = null;
			await current?.close();
		},
	};
}

/**
 * A provision that hands out the engine it was given and nothing else. For callers that bring
 * their own, which is what tests do; the engine stays theirs to close.
 */
export function fixedFaceProvision(given: FaceEngine | null, modelDir: string): FaceProvision {
	return {
		engine: given,
		status() {
			return {
				state: given === null ? "missing" : "ready",
				mode: "manual",
				model: given?.model ?? null,
				modelDir,
				progress: null,
				error: null,
			};
		},
		load: () => Promise.resolve(given),
		install() {
			if (given !== null) return Promise.resolve(given);
			return Promise.reject(
				new AppError("not_configured", "This installation was started without a face engine"),
			);
		},
		installInBackground() {
			// Nothing to fetch: the engine was chosen by whoever started the runtime.
		},
		// Nothing ever changes here, so there is nothing to tell.
		onChange: () => () => undefined,
		onReady: () => () => undefined,
		close: () => Promise.resolve(),
	};
}
