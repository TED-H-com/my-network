import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { FaceModelStatus } from "../../shared/api.ts";
import { AppError } from "../../shared/errors.ts";
import type { FaceModelMode } from "../../shared/vocab.ts";
import type { EncodedImage } from "../imaging/normalize.ts";
import type { Logger } from "../log.ts";
import { checkModels, FACE_MODEL_ID, type ModelFile } from "./models.ts";
import { createFaceProvision, type FaceProvisionOptions, fixedFaceProvision } from "./provision.ts";
import { EMBEDDING_SIZE, type FaceEngine } from "./types.ts";

/** Stands in for the neural networks only. Counting `close` is what these tests need of it. */
class FakeEngine implements FaceEngine {
	readonly model = "fake-detector+fake-recogniser";
	closes = 0;
	async detect() {
		return [];
	}
	async embed() {
		return new Float32Array(EMBEDDING_SIZE);
	}
	async crop(): Promise<EncodedImage> {
		return { bytes: Buffer.alloc(0), mime: "image/webp", width: 0, height: 0 };
	}
	async close() {
		this.closes += 1;
	}
}

const pause = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

describe("face model provision", () => {
	const a = Buffer.from("stand-in detector, a little longer than the other file");
	const b = Buffer.from([8, 0, 255, 3, 1, 42, 55, 9, 9, 9]);
	const total = a.length + b.length;
	const bodies: Record<string, Buffer> = { "/one": a, "/two": b };

	const requests: string[] = [];
	const send = (url: string, res: ServerResponse): void => {
		const body = bodies[url];
		if (body === undefined) {
			res.writeHead(404).end();
			return;
		}
		// Two pieces, so progress is reported more than once per file.
		res.write(body.subarray(0, 4));
		res.end(body.subarray(4));
	};
	/** What the download site does with the n-th request (counted from 1). Reset before each test. */
	let respond: (url: string, res: ServerResponse, nth: number) => void = send;
	const server = createServer((req, res) => {
		const url = req.url ?? "";
		requests.push(url);
		respond(url, res, requests.length);
	});

	let files: ModelFile[];
	let root: string;
	let dir: string;
	let built: FakeEngine[];
	let lines: Array<{ level: string; message: string; fields: Record<string, unknown> }>;
	let log: Logger;

	beforeAll(async () => {
		await new Promise<void>((done, fail) => {
			server.once("error", fail);
			server.listen(0, "127.0.0.1", done);
		});
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("No local test port");
		files = Object.entries(bodies).map(([url, body]) => ({
			name: url.slice(1),
			url: `http://127.0.0.1:${address.port}${url}`,
			bytes: body.length,
			sha256: createHash("sha256").update(body).digest("hex"),
			licence: "CC0",
		}));
	});
	afterAll(async () => {
		await new Promise<void>((done) => {
			server.close(() => done());
			server.closeAllConnections();
		});
	});
	beforeEach(async () => {
		root = await mkdtemp(join(tmpdir(), "mn-provision-"));
		dir = join(root, "models");
		requests.length = 0;
		respond = send;
		built = [];
		lines = [];
		const at = (level: string) => (message: string, fields?: Record<string, unknown>) => {
			lines.push({ level, message, fields: fields ?? {} });
		};
		log = { debug: at("debug"), info: at("info"), warn: at("warn"), error: at("error") };
	});
	afterEach(async () => {
		await rm(root, { recursive: true, force: true });
	});

	/** As the real factory does: the files are verified first, and an engine exists only then. */
	async function build({ modelDir }: { modelDir: string }): Promise<FaceEngine> {
		const { missing, damaged } = await checkModels(modelDir, files);
		if (missing.length + damaged.length > 0) {
			throw new AppError("not_configured", `Missing or damaged face models in ${modelDir}`);
		}
		const engine = new FakeEngine();
		built.push(engine);
		return engine;
	}

	function provisionFor(mode: FaceModelMode, extra: Partial<FaceProvisionOptions> = {}) {
		return createFaceProvision({
			modelDir: dir,
			mode,
			log,
			files,
			createEngine: build,
			retryDelaysMs: [],
			...extra,
		});
	}

	async function installFiles(contents: Record<string, Buffer> = { one: a, two: b }) {
		await mkdir(dir, { recursive: true });
		for (const [name, body] of Object.entries(contents)) await writeFile(join(dir, name), body);
	}

	const failedFetches = () =>
		lines.filter((line) => line.message === "the face models could not be fetched");

	it("switched off: no engine, no request, and the model folder is left alone", async () => {
		const provision = provisionFor("off");
		expect(provision.status()).toEqual({
			state: "off",
			mode: "off",
			model: null,
			modelDir: dir,
			progress: null,
			error: null,
		});
		expect(await provision.load()).toBeNull();
		provision.installInBackground();
		await expect(provision.install()).rejects.toMatchObject({ code: "not_configured" });
		await pause(30);
		expect(requests).toEqual([]);
		expect(await readdir(root)).toEqual([]);

		// Not even models that are installed are loaded.
		await installFiles();
		expect(await provision.load()).toBeNull();
		expect(provision.engine).toBeNull();
		expect(provision.status().state).toBe("off");
		expect(built).toEqual([]);
		await provision.close();
	});

	it("manual: never fetches by itself, and fetches when the owner asks", async () => {
		const provision = provisionFor("manual");
		const arrivals: FaceEngine[] = [];
		provision.onReady((engine) => arrivals.push(engine));

		expect(await provision.load()).toBeNull();
		expect(provision.status()).toMatchObject({ state: "missing", mode: "manual", model: null });
		provision.installInBackground();
		await pause(30);
		expect(requests).toEqual([]);
		expect(provision.status().state).toBe("missing");

		const engine = await provision.install();
		expect(provision.engine).toBe(engine);
		expect(provision.status()).toEqual({
			state: "ready",
			mode: "manual",
			model: "fake-detector+fake-recogniser",
			modelDir: dir,
			progress: null,
			error: null,
		});
		expect(arrivals).toEqual([engine]);
		expect(requests).toEqual(["/one", "/two"]);
		expect((await checkModels(dir, files)).present).toEqual(files);

		// Asking again finds everything in place.
		expect(await provision.install()).toBe(engine);
		expect(await provision.load()).toBe(engine);
		expect(requests).toEqual(["/one", "/two"]);
		expect(built).toHaveLength(1);

		await provision.close();
		expect(built[0]?.closes).toBe(1);
		expect(provision.engine).toBeNull();
	});

	it("auto: fetches in the background, says how far it is, and tells when the engine is there", async () => {
		const provision = provisionFor("auto");
		const seen: FaceModelStatus[] = [];
		provision.onChange(() => seen.push(provision.status()));
		const arrivals: FaceEngine[] = [];
		provision.onReady((engine) => arrivals.push(engine));

		expect(await provision.load()).toBeNull();
		provision.installInBackground();
		// Asked twice, fetched once.
		provision.installInBackground();
		await vi.waitFor(() => expect(provision.status().state).toBe("ready"));
		expect(requests).toEqual(["/one", "/two"]);

		const downloading = seen.filter((status) => status.state === "downloading");
		expect(downloading[0]).toMatchObject({
			mode: "auto",
			model: null,
			progress: { received: 0, total },
			error: null,
		});
		expect(downloading.at(-1)?.progress).toEqual({ received: total, total });
		const received = downloading.map((status) => status.progress?.received ?? -1);
		expect(received).toEqual([...received].sort((x, y) => x - y));
		// One sum over both files: the first one complete, then the second on top of it.
		expect(received).toContain(a.length);
		expect(received.at(-1)).toBe(total);
		expect(seen.at(-1)).toMatchObject({ state: "ready", progress: null, error: null });
		expect(arrivals).toEqual([provision.engine]);
		expect(lines).toContainEqual({
			level: "info",
			message: "the face models are installed",
			fields: { modelDir: dir, model: "fake-detector+fake-recogniser" },
		});
		await provision.close();
	});

	it("uses installed models without asking the download site", async () => {
		await installFiles();
		const provision = provisionFor("auto");
		const arrivals: FaceEngine[] = [];
		provision.onReady((engine) => arrivals.push(engine));

		const [first, second] = await Promise.all([provision.load(), provision.load()]);
		expect(first).not.toBeNull();
		expect(second).toBe(first);
		expect(provision.status()).toMatchObject({ state: "ready", mode: "auto" });
		expect(arrivals).toEqual([first]);

		provision.installInBackground();
		await pause(30);
		expect(requests).toEqual([]);
		expect(built).toHaveLength(1);
		await provision.close();
	});

	it("says why damaged models could not be loaded, and replaces only the damaged file", async () => {
		// The right size with the wrong content: only reading the whole file shows it.
		await installFiles({ one: a, two: Buffer.alloc(b.length) });
		const provision = provisionFor("manual");
		expect(await provision.load()).toBeNull();
		expect(provision.status()).toEqual({
			state: "failed",
			mode: "manual",
			model: null,
			modelDir: dir,
			progress: null,
			error: `not_configured: Missing or damaged face models in ${dir}`,
		});
		expect(lines).toContainEqual(
			expect.objectContaining({ level: "warn", message: "the face models could not be loaded" }),
		);

		const seen: FaceModelStatus[] = [];
		provision.onChange(() => seen.push(provision.status()));
		const engine = await provision.install();
		expect(requests).toEqual(["/two"]);
		// What was already in place counts as received from the start.
		expect(seen.find((status) => status.state === "downloading")?.progress).toEqual({
			received: a.length,
			total,
		});
		expect(provision.status()).toMatchObject({ state: "ready", error: null });
		expect(provision.engine).toBe(engine);
		await provision.close();
	});

	it("reports a failed download and tries again after the pause", async () => {
		respond = (url, res, nth) => {
			if (nth === 1) res.writeHead(503).end();
			else send(url, res);
		};
		const provision = provisionFor("auto", { retryDelaysMs: [20] });
		const seen: FaceModelStatus[] = [];
		provision.onChange(() => seen.push(provision.status()));
		provision.installInBackground();
		await vi.waitFor(() => expect(provision.status().state).toBe("ready"));

		expect(seen).toContainEqual({
			state: "failed",
			mode: "auto",
			model: null,
			modelDir: dir,
			progress: null,
			error: "upstream_failed: one returned HTTP 503",
		});
		expect(requests).toEqual(["/one", "/one", "/two"]);
		expect(failedFetches().map((line) => line.fields.nextAttemptInSeconds)).toEqual([0]);
		expect(provision.status().error).toBeNull();
		await provision.close();
	});

	it("gives up after the last pause, until the owner asks", async () => {
		respond = (_url, res) => {
			res.writeHead(503).end();
		};
		const provision = provisionFor("auto", { retryDelaysMs: [1] });
		provision.installInBackground();
		await vi.waitFor(() => expect(failedFetches()).toHaveLength(2));
		expect(failedFetches().map((line) => line.fields.nextAttemptInSeconds)).toEqual([0, null]);
		await pause(40);
		expect(requests).toEqual(["/one", "/one"]);
		expect(provision.status()).toMatchObject({
			state: "failed",
			progress: null,
			error: "upstream_failed: one returned HTTP 503",
		});
		expect(provision.engine).toBeNull();

		respond = send;
		const engine = await provision.install();
		expect(provision.engine).toBe(engine);
		expect(provision.status()).toMatchObject({ state: "ready", error: null });
		await provision.close();
	});

	it("stops a download when closed, and starts nothing afterwards", async () => {
		respond = (_url, res) => {
			// Two bytes, then silence.
			res.write(a.subarray(0, 2));
		};
		const provision = provisionFor("auto", { retryDelaysMs: [1] });
		provision.installInBackground();
		await vi.waitFor(() => expect(provision.status().progress?.received).toBe(2));

		await provision.close();
		expect(provision.engine).toBeNull();
		expect(await readdir(dir)).toEqual([]);
		await pause(40);
		expect(requests).toEqual(["/one"]);
		// Being stopped is not a failure to report.
		expect(failedFetches()).toEqual([]);
		expect(lines.filter((line) => line.level === "warn" || line.level === "error")).toEqual([]);

		expect(await provision.load()).toBeNull();
		provision.installInBackground();
		await expect(provision.install()).rejects.toMatchObject({ code: "internal" });
		await pause(20);
		expect(requests).toEqual(["/one"]);
		expect(built).toEqual([]);
	});

	it("releases an engine that finishes loading after it was closed", async () => {
		await installFiles();
		let release: () => void = () => undefined;
		const gate = new Promise<void>((done) => {
			release = done;
		});
		const provision = provisionFor("manual", {
			createEngine: async (options) => {
				await gate;
				return build(options);
			},
		});
		const arrivals: FaceEngine[] = [];
		provision.onReady((engine) => arrivals.push(engine));

		const loading = provision.load();
		const closing = provision.close();
		release();
		expect(await loading).toBeNull();
		await closing;
		expect(built).toHaveLength(1);
		expect(built[0]?.closes).toBe(1);
		expect(provision.engine).toBeNull();
		expect(arrivals).toEqual([]);
	});

	it("lets two requests to install share one download", async () => {
		const provision = provisionFor("manual");
		const first = provision.install();
		const second = provision.install();
		expect(second).toBe(first);
		const engine = await first;
		expect(await second).toBe(engine);
		expect(requests).toEqual(["/one", "/two"]);
		expect(built).toHaveLength(1);
		await provision.close();
	});

	it("keeps one engine when two were built at the same time", async () => {
		let calls = 0;
		let release: () => void = () => undefined;
		const gate = new Promise<void>((done) => {
			release = done;
		});
		const provision = provisionFor("manual", {
			createEngine: async (options) => {
				calls += 1;
				// The engine built for the installation is held back until another is in use.
				if (calls === 1) await gate;
				return build(options);
			},
		});
		const arrivals: FaceEngine[] = [];
		provision.onReady((engine) => arrivals.push(engine));

		const installing = provision.install();
		await vi.waitFor(() => expect(calls).toBe(1));
		const loaded = await provision.load();
		expect(loaded).not.toBeNull();
		release();
		expect(await installing).toBe(loaded);
		expect(provision.engine).toBe(loaded);
		// The one that came second was released; nobody was told about it.
		expect(built.map((engine) => engine.closes)).toEqual([0, 1]);
		expect(arrivals).toEqual([loaded]);
		await provision.close();
		expect(built.map((engine) => engine.closes)).toEqual([1, 1]);
	});

	it("keeps loading when a listener fails, and tells nobody who stopped listening", async () => {
		await installFiles();
		const provision = provisionFor("manual");
		provision.onReady(() => {
			throw new Error("listener broke");
		});
		provision.onChange(() => {
			throw new Error("listener broke");
		});
		let left = 0;
		const stopReady = provision.onReady(() => {
			left += 1;
		});
		const stopChange = provision.onChange(() => {
			left += 1;
		});
		stopReady();
		stopChange();
		let told = 0;
		provision.onReady(() => {
			told += 1;
		});

		expect(await provision.load()).not.toBeNull();
		expect(provision.status().state).toBe("ready");
		expect(told).toBe(1);
		expect(left).toBe(0);
		expect(lines.filter((line) => line.level === "warn").map((line) => line.message)).toEqual([
			"a listener for the state of the face models failed",
			"a listener for the arrival of the face models failed",
		]);
		await provision.close();
	});

	it("gives up a download that takes too long", async () => {
		respond = (_url, res) => {
			res.write(a.subarray(0, 2));
		};
		const provision = provisionFor("manual", { downloadTimeoutMs: 60 });
		await expect(provision.install()).rejects.toMatchObject({ code: "upstream_timeout" });
		expect(provision.status()).toMatchObject({
			state: "failed",
			progress: null,
			error: `upstream_timeout: Could not download one to ${dir}`,
		});
		expect(await readdir(dir)).toEqual([]);
		await provision.close();
	});
});

describe("a face engine brought by the caller", () => {
	it("is handed out as it is, and stays the caller's to close", async () => {
		const engine = new FakeEngine();
		const provision = fixedFaceProvision(engine, "/nowhere");
		expect(provision.engine).toBe(engine);
		expect(provision.status()).toEqual({
			state: "ready",
			mode: "manual",
			model: "fake-detector+fake-recogniser",
			modelDir: "/nowhere",
			progress: null,
			error: null,
		});
		expect(await provision.load()).toBe(engine);
		expect(await provision.install()).toBe(engine);
		provision.installInBackground();
		await provision.close();
		expect(engine.closes).toBe(0);
	});

	it("can be none at all", async () => {
		const provision = fixedFaceProvision(null, "/nowhere");
		expect(provision.engine).toBeNull();
		expect(provision.status()).toMatchObject({ state: "missing", model: null });
		expect(await provision.load()).toBeNull();
		await expect(provision.install()).rejects.toMatchObject({ code: "not_configured" });
		await provision.close();
	});
});

const realModels = resolve(
	import.meta.dirname,
	"../../..",
	process.env.MYNETWORK_MODEL_DIR ?? "./models",
);
const haveModels = existsSync(realModels) || process.env.MYNETWORK_REQUIRE_MODELS === "1";

it.skipIf(!haveModels)("loads the real models from their folder", async () => {
	const silent: Logger = {
		debug: () => undefined,
		info: () => undefined,
		warn: () => undefined,
		error: () => undefined,
	};
	const provision = createFaceProvision({ modelDir: realModels, mode: "manual", log: silent });
	try {
		const engine = await provision.load();
		expect(provision.status()).toEqual({
			state: "ready",
			mode: "manual",
			model: FACE_MODEL_ID,
			modelDir: realModels,
			progress: null,
			error: null,
		});
		expect(engine?.model).toBe(FACE_MODEL_ID);
		expect(provision.engine).toBe(engine);
	} finally {
		await provision.close();
	}
	expect(provision.engine).toBeNull();
});
