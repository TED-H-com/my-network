import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import { hasPassphrase, issueSetupCode, loginMethod } from "./auth/setup.ts";
import { type AppRuntime, createRuntime, type RuntimeOverrides } from "./bootstrap.ts";
import type { AppConfig } from "./config.ts";
import { type CardWork, createCardWork } from "./domain/pipeline.ts";
import { seedDefaultTags } from "./domain/tags.ts";
import { createApp } from "./http/app.ts";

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

export async function startServer(
	config: AppConfig,
	overrides: RuntimeOverrides = {},
): Promise<RunningServer> {
	const runtime = await createRuntime(config, overrides);
	const app = createApp(runtime.ctx);
	const faceModels = runtime.ctx.faceModels;

	let setupCode: string | null = null;
	try {
		if (loginMethod(config) === "passphrase" && !(await hasPassphrase(runtime.ctx.db))) {
			setupCode = await issueSetupCode(runtime.ctx.db, runtime.ctx.now().toISOString());
		}
		// A new installation is given the usual relationship tags, once.
		const at = runtime.ctx.now().toISOString();
		await runtime.ctx.db.transaction().execute((tx) => seedDefaultTags(tx, at));
		// Before the first request and the first job, so neither sees a server without faces
		// when the models are installed. A failure is recorded in the state, not thrown.
		await faceModels.load();
	} catch (error) {
		await runtime.close();
		throw error;
	}

	const { server, port } = await new Promise<{
		server: ReturnType<typeof serve>;
		port: number;
	}>((resolve, reject) => {
		const created = serve(
			{ fetch: app.fetch, port: config.port, hostname: config.host },
			(info: AddressInfo) => resolve({ server: created, port: info.port }),
		);
		created.once("error", reject);
	}).catch(async (error: unknown) => {
		await runtime.close();
		throw error;
	});

	const browsable = config.host === "0.0.0.0" || config.host === "::" ? "127.0.0.1" : config.host;
	const localUrl = `http://${browsable.includes(":") ? `[${browsable}]` : browsable}:${port}`;
	const faces = faceModels.status();
	runtime.ctx.log.info("server listening", {
		url: localUrl,
		backend: config.backend,
		dataDir: config.dataDir,
		faceModels: faces.state,
		faceModelDir: faces.modelDir,
	});

	const closeServer = (): Promise<void> =>
		new Promise<void>((resolve) => {
			server.close(() => resolve());
			if ("closeAllConnections" in server) server.closeAllConnections();
		});

	// Cards captured before the last stop are picked up where they were left.
	const work = createCardWork(runtime.ctx);
	try {
		const found = await work.start();
		if (found.prepare > 0 || found.read > 0 || found.failed > 0 || found.faces) {
			runtime.ctx.log.info("unfinished card work picked up", { ...found });
		}
	} catch (error) {
		await work.stop();
		await closeServer();
		await runtime.close();
		throw error;
	}

	// Only in `auto` mode, and only when the models are not there: the server does not wait for
	// them. Once they arrive the card work looks at every photo stored in the meantime.
	faceModels.installInBackground();

	let closing: Promise<void> | undefined;
	const close = (): Promise<void> => {
		closing ??= (async () => {
			await closeServer();
			// Running jobs are interrupted and handed back to the queue before storage closes.
			await work.stop();
			// Stops a download of the face models, releases them, then closes storage.
			await runtime.close();
		})();
		return closing;
	};

	return { runtime, work, port, localUrl, setupCode, close };
}
