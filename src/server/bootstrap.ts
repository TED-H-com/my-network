import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { type BlobStore, FsBlobStore } from "./blobs/store.ts";
import type { AppConfig } from "./config.ts";
import type { AppContext } from "./context.ts";
import { type DatabaseHandle, openDatabase } from "./db/connect.ts";
import { createEventBus } from "./events.ts";
import type { FaceEngine } from "./face/types.ts";
import { createLogger, type Logger } from "./log.ts";
import { loadOrCreateMasterKey } from "./secrets.ts";

export interface AppRuntime {
	ctx: AppContext;
	database: DatabaseHandle;
	close(): Promise<void>;
}

export interface RuntimeOverrides {
	log?: Logger;
	now?: () => Date;
	blobs?: BlobStore;
	/** Face engine to use. Omitted: none (face features report that the models are missing). */
	faces?: FaceEngine | null;
}

/** Opens storage and assembles the context shared by the HTTP server, the CLI and the MCP server. */
export async function createRuntime(
	config: AppConfig,
	overrides: RuntimeOverrides = {},
): Promise<AppRuntime> {
	await mkdir(config.dataDir, { recursive: true, mode: 0o700 });
	const database = await openDatabase(config);
	const blobs = overrides.blobs ?? new FsBlobStore(join(config.dataDir, "blobs"));
	const ctx: AppContext = {
		config,
		db: database.db,
		dialect: database.dialect,
		blobs,
		faces: overrides.faces ?? null,
		events: createEventBus(),
		masterKey: loadOrCreateMasterKey(config),
		log: overrides.log ?? createLogger(config.logLevel),
		now: overrides.now ?? (() => new Date()),
	};
	return {
		ctx,
		database,
		close: () => database.close(),
	};
}
