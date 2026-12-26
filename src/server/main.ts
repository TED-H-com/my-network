import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import { hasPassphrase, issueSetupCode, loginMethod } from "./auth/setup.ts";
import { type AppRuntime, createRuntime, type RuntimeOverrides } from "./bootstrap.ts";
import type { AppConfig } from "./config.ts";
import { createApp } from "./http/app.ts";

export interface RunningServer {
	runtime: AppRuntime;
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

	let setupCode: string | null = null;
	try {
		if (loginMethod(config) === "passphrase" && !(await hasPassphrase(runtime.ctx.db))) {
			setupCode = await issueSetupCode(runtime.ctx.db, runtime.ctx.now().toISOString());
		}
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
	runtime.ctx.log.info("server listening", {
		url: localUrl,
		backend: config.backend,
		dataDir: config.dataDir,
	});

	let closing: Promise<void> | undefined;
	const close = (): Promise<void> => {
		closing ??= (async () => {
			await new Promise<void>((resolve) => {
				server.close(() => resolve());
				if ("closeAllConnections" in server) server.closeAllConnections();
			});
			await runtime.close();
		})();
		return closing;
	};

	return { runtime, port, localUrl, setupCode, close };
}
