import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import { hasPassphrase, issueSetupCode, loginMethod } from "./auth/setup.ts";
import { type AppRuntime, createRuntime, type RuntimeOverrides } from "./bootstrap.ts";
import type { AppConfig } from "./config.ts";
import type { AppContext } from "./context.ts";
import { sweepUnreferencedBlobs } from "./domain/lifecycle.ts";
import { type CardWork, createCardWork, reconcileCards } from "./domain/pipeline.ts";
import { scheduledBackups } from "./domain/scheduled-backups.ts";
import { seedDefaultTags } from "./domain/tags.ts";
import { startGoogleWorker } from "./google/jobs.ts";
import { createApp } from "./http/app.ts";
import { startupPhase } from "./startup.ts";

export interface RunningServer {
	runtime: AppRuntime;
	/** The background work on captured cards. Tests wait on it; nothing else needs to. */
	work: CardWork;
	port: number;
	/** Address for clients on this machine. */
	localUrl: string;
	/**
	 * Set while the installation has no passphrase yet: the one-time code the owner types on the
	 * setup page. It is shown to whoever started the server and stored only as a hash.
	 */
	setupCode: string | null;
	close(): Promise<void>;
}

interface ServerTimings {
	backupInitialDelayMs?: number;
	backupIntervalMs?: number;
	sweepInitialDelayMs?: number;
	sweepIntervalMs?: number;
	idleTimeoutMs?: number;
}

function scheduleBlobSweeps(ctx: AppContext, timings: ServerTimings): () => Promise<void> {
	let running: Promise<void> | undefined;
	async function sweep(): Promise<void> {
		try {
			const freed = await sweepUnreferencedBlobs(ctx);
			if (freed.blobs > 0) ctx.log.info("unreferenced images removed", freed);
		} catch (error) {
			ctx.log.warn("could not sweep unreferenced images", { error });
		}
	}

	function tick(): void {
		timer = setTimeout(tick, timings.sweepIntervalMs ?? 24 * 60 * 60_000).unref();
		// Skip a tick if storage is still busy with the previous sweep.
		running ??= sweep().finally(() => {
			running = undefined;
		});
	}
	let timer = setTimeout(tick, timings.sweepInitialDelayMs ?? 15 * 60_000).unref();
	return async () => {
		clearTimeout(timer);
		await running;
	};
}

export async function startServer(
	config: AppConfig,
	overrides: RuntimeOverrides = {},
	timings: ServerTimings = {},
): Promise<RunningServer> {
	const runtime = await createRuntime(config, overrides);
	startupPhase("registering routes");
	const app = createApp(runtime.ctx);
	const faceModels = runtime.ctx.faceModels;

	let setupCode: string | null = null;
	try {
		startupPhase("preparing setup code and tags");
		if (loginMethod(config) === "passphrase" && !(await hasPassphrase(runtime.ctx.db))) {
			setupCode = await issueSetupCode(runtime.ctx.db, runtime.ctx.now().toISOString());
		}
		// A new installation is given the usual relationship tags, once.
		const at = runtime.ctx.now().toISOString();
		await runtime.ctx.db.transaction().execute((tx) => seedDefaultTags(tx, at));
		// Before the first request and the first job, so neither sees a server without faces
		// when the models are installed. A failure is recorded in the state, not thrown.
		startupPhase("loading face models");
		await faceModels.load();
		// This pass can wait out a rebuild. Finish it before accepting any requests,
		// but only let workers claim jobs once the server has bound its port.
		startupPhase("reconciling cards");
		const found = await reconcileCards(runtime.ctx, "startup");
		if (found.prepare > 0 || found.read > 0 || found.failed > 0 || found.faces) {
			runtime.ctx.log.info("unfinished card work picked up", { ...found });
		}
	} catch (error) {
		await runtime.close();
		throw error;
	}

	startupPhase("binding HTTP listener");
	const { server, port } = await new Promise<{
		server: ReturnType<typeof serve>;
		port: number;
	}>((resolve, reject) => {
		const created = serve(
			{ fetch: app.fetch, port: config.port, hostname: config.host },
			(info: AddressInfo) => resolve({ server: created, port: info.port }),
		);
		// Node derives headersTimeout from requestTimeout at construction. Keep its default
		// header deadline and let large uploads run as long as bytes keep moving.
		if ("requestTimeout" in created) created.requestTimeout = 0;
		created.setTimeout(timings.idleTimeoutMs ?? 120_000);
		created.once("error", reject);
	}).catch(async (error: unknown) => {
		await runtime.close();
		throw error;
	});

	startupPhase("starting workers");
	const browsable = config.host === "0.0.0.0" || config.host === "::" ? "127.0.0.1" : config.host;
	const localUrl = `http://${browsable.includes(":") ? `[${browsable}]` : browsable}:${port}`;
	const faces = faceModels.status();
	runtime.ctx.log.info("server listening", {
		url: localUrl,
		backend: config.backend,
		dataDir: config.dataDir,
		faceModels: faces.state,
		faceModelDir: faces.modelDir,
		trustedProxies: config.trustedProxies,
		trustedProxiesSource: config.trustedProxiesSource,
	});

	const { imaging, log } = runtime.ctx;
	void imaging.warmUp().catch((error: unknown) => {
		if (!imaging.closed) log.warn("could not warm up OpenCV", { error });
	});

	const closeServer = (): Promise<void> =>
		new Promise<void>((resolve) => {
			server.close(() => resolve());
			if ("closeAllConnections" in server) server.closeAllConnections();
		});

	const work = createCardWork(runtime.ctx);
	try {
		work.startWorkers();
	} catch (error) {
		await Promise.all([work.stop(), imaging.close()]);
		await closeServer();
		await runtime.close();
		throw error;
	}

	// Only in `auto` mode, and only when the models are not there: the server does not wait for
	// them. Once they arrive the card work looks at every photo stored in the meantime.
	faceModels.installInBackground();
	startGoogleWorker(runtime.ctx);
	const stopSweeps = scheduleBlobSweeps(runtime.ctx, timings);
	const backups = scheduledBackups(runtime.ctx);
	await backups.start(timings.backupInitialDelayMs, timings.backupIntervalMs);

	let closing: Promise<void> | undefined;
	const close = (): Promise<void> => {
		closing ??= (async () => {
			await Promise.all([closeServer(), stopSweeps(), backups.stop()]);
			// Running jobs are interrupted and handed back to the queue before storage closes.
			await Promise.all([work.stop(), imaging.close()]);
			// Stops a download of the face models, releases them, then closes storage.
			await runtime.close();
		})();
		return closing;
	};

	return { runtime, work, port, localUrl, setupCode, close };
}
