import { once } from "node:events";
import { IncomingMessage, request, Server } from "node:http";
import { connect } from "node:net";
import { Worker } from "node:worker_threads";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { photoBytes } from "../../test/helpers/faces.ts";
import { createTestRuntime, type TestRuntime } from "../../test/helpers/runtime.ts";
import { createApiToken } from "./auth/tokens.ts";
import { saveBlob } from "./blobs/blobs.ts";
import { createCard } from "./domain/cards.ts";
import * as lifecycle from "./domain/lifecycle.ts";
import * as imaging from "./imaging/worker.ts";
import { type RunningServer, startServer } from "./main.ts";

describe("server lifetime", () => {
	let runtime: TestRuntime;
	let server: RunningServer | undefined;

	beforeEach(async () => {
		runtime = await createTestRuntime();
		server = undefined;
	});
	afterEach(async () => {
		await server?.close();
		vi.useRealTimers();
		vi.restoreAllMocks();
		await runtime.dispose();
	});

	it("finishes the startup card check before listening", async () => {
		await createCard(runtime.ctx, { front: await photoBytes() });
		await runtime.ctx.db.updateTable("job").set({ status: "failed" }).execute();
		await runtime.close();

		const listen = vi.spyOn(Server.prototype, "listen");
		const pickedUp = vi.fn();
		const log = runtime.ctx.log;
		vi.spyOn(log, "info").mockImplementation((message, fields) => {
			if (message === "unfinished card work picked up") pickedUp(fields);
		});
		server = await startServer(runtime.config, { ...runtime.storage, log });
		expect(pickedUp).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ failed: 1 }));
		expect(pickedUp).toHaveBeenCalledBefore(listen);
	});

	it("warns on failed background warm-up and starts a fresh worker", async () => {
		await runtime.close();
		let starts = 0;
		const client = imaging.createImagingWorker({
			spawn: (entry) =>
				++starts === 1
					? new Worker("throw new Error('startup failed')", { eval: true })
					: new Worker(entry),
		});
		vi.spyOn(imaging, "createImagingWorker").mockReturnValueOnce(client);
		const log = runtime.ctx.log;
		const warn = vi.spyOn(log, "warn");
		server = await startServer(runtime.config, { ...runtime.storage, log });
		await vi.waitFor(
			() =>
				expect(warn).toHaveBeenCalledWith("could not warm up OpenCV", {
					error: expect.objectContaining({ code: "internal" }),
				}),
			{ timeout: 5000 },
		);
		await expect(server.runtime.ctx.imaging.warmUp()).resolves.toBeGreaterThan(0);
		expect(starts).toBe(2);
	});

	it("stops the server while a card waits on a stalled imaging worker", async () => {
		const front = await photoBytes();
		await runtime.close();
		const thread = new Worker("setInterval(() => {}, 1000)", { eval: true });
		const client = imaging.createImagingWorker({ spawn: () => thread });
		vi.spyOn(imaging, "createImagingWorker").mockReturnValueOnce(client);
		const run = vi.spyOn(client, "run");
		try {
			server = await startServer(runtime.config, runtime.storage);
			await createCard(server.runtime.ctx, { front });
			await vi.waitFor(
				() => expect(run).toHaveBeenCalledWith(expect.objectContaining({ kind: "detect" })),
				{ timeout: 5000 },
			);
			await server.close();
			expect(thread.threadId).toBe(-1);
		} finally {
			await thread.terminate();
		}
	});

	it("cancels pending imaging work when a standalone runtime closes", async () => {
		const pending = expect(runtime.ctx.imaging.warmUp()).rejects.toMatchObject({
			code: "internal",
			message: "Imaging worker closed",
		});
		await runtime.close();
		await pending;
		expect(runtime.ctx.imaging.closed).toBe(true);
	});

	it("logs a failed sweep, repeats without overlap and stops on close", async () => {
		const bytes = await photoBytes();
		const sha = await saveBlob(runtime.ctx, runtime.ctx.db, { bytes, mime: "image/jpeg" });
		const later = runtime.ctx.now().getTime() + 2 * 60 * 60 * 1000;
		await runtime.close();
		const error = new Error("Storage unavailable");
		const sweep = vi.spyOn(lifecycle, "sweepUnreferencedBlobs").mockRejectedValueOnce(error);
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
		server = await startServer(
			runtime.config,
			{ ...runtime.storage, now: () => new Date(later) },
			{ sweepInitialDelayMs: 100, sweepIntervalMs: 500 },
		);
		const { ctx } = server.runtime;
		const warn = vi.spyOn(ctx.log, "warn");
		const info = vi.spyOn(ctx.log, "info");
		await vi.advanceTimersByTimeAsync(99);
		expect(sweep).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		expect(sweep).toHaveBeenCalledTimes(1);
		expect(warn).toHaveBeenCalledWith(expect.any(String), { error });
		expect(await ctx.blobs.exists(sha)).toBe(true);

		// Keep the second sweep in progress across two more ticks.
		const remove = ctx.blobs.delete.bind(ctx.blobs);
		let release: (() => void) | undefined;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const deleting = vi.spyOn(ctx.blobs, "delete").mockImplementationOnce(async (key) => {
			await gate;
			await remove(key);
		});
		const closeStorage = vi.spyOn(server.runtime, "close");
		let closing: Promise<void>;
		try {
			await vi.advanceTimersByTimeAsync(500);
			await vi.waitFor(() => expect(deleting).toHaveBeenCalledWith(sha));
			await vi.advanceTimersByTimeAsync(1000);
			expect(sweep).toHaveBeenCalledTimes(2);
			closing = server.close();
			await vi.advanceTimersByTimeAsync(1500);
			expect(closeStorage).not.toHaveBeenCalled();
		} finally {
			release?.();
		}
		await closing;
		expect(closeStorage).toHaveBeenCalledTimes(1);
		expect(info).toHaveBeenCalledWith(expect.any(String), { blobs: 1, bytes: bytes.length });
		expect(await ctx.blobs.exists(sha)).toBe(false);
		await vi.advanceTimersByTimeAsync(1500);
		expect(sweep).toHaveBeenCalledTimes(2);
	});

	it("keeps the default header deadline and accepts a body flowing longer than the idle timeout", async () => {
		await runtime.close();
		const listen = vi.spyOn(Server.prototype, "listen");
		const idleTimeoutMs = 500;
		server = await startServer(runtime.config, runtime.storage, { idleTimeoutMs });
		const { ctx } = server.runtime;
		const { token } = await createApiToken(ctx.db, ctx.now().toISOString(), {
			name: "upload",
			scope: "write",
		});
		const upload = request(`${server.localUrl}/api/tags`, {
			method: "POST",
			headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
		});
		const response = once(upload, "response");
		upload.write('{"category":"industry","name":"');
		let chunks = 0;
		const timer = setInterval(() => {
			if (++chunks < 8) upload.write("x");
			else {
				clearInterval(timer);
				upload.end('"}');
			}
		}, idleTimeoutMs / 5);
		try {
			const [reply] = await response;
			if (!(reply instanceof IncomingMessage)) throw new Error("Expected an HTTP response");
			reply.resume();
			expect(reply.statusCode).toBe(201);
			expect(listen.mock.contexts[0]).toMatchObject({
				requestTimeout: 0,
				headersTimeout: new Server().headersTimeout,
				timeout: idleTimeoutMs,
			});
		} finally {
			clearInterval(timer);
			upload.destroy();
		}
	});

	it("disconnects a client that sends nothing", async () => {
		await runtime.close();
		server = await startServer(runtime.config, runtime.storage, { idleTimeoutMs: 100 });
		const socket = connect(server.port, "127.0.0.1");
		try {
			await once(socket, "connect");
			await once(socket, "close", { signal: AbortSignal.timeout(3000) });
			expect(socket.destroyed).toBe(true);
		} finally {
			socket.destroy();
		}
	});
});
