import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { AppError } from "../shared/errors.ts";
import { type BlobStore, FsBlobStore } from "./blobs/store.ts";
import { SupabaseBlobStore } from "./blobs/supabase.ts";
import type { AppConfig } from "./config.ts";
import type { AppContext } from "./context.ts";
import { type DatabaseHandle, openDatabase } from "./db/connect.ts";
import { ensureSearchKeys } from "./domain/search-keys.ts";
import { createEventBus } from "./events.ts";
import { createFaceProvision, type FaceProvision, fixedFaceProvision } from "./face/provision.ts";
import type { FaceEngine } from "./face/types.ts";
import { createImagingWorker } from "./imaging/worker.ts";
import { createLogger, type Logger } from "./log.ts";
import { loadOrCreateMasterKey } from "./secrets.ts";

export interface AppRuntime {
	ctx: AppContext;
	database: DatabaseHandle;
	close(): Promise<void>;
}

export interface RuntimeOverrides {
	log?: Logger;
	/** Doctor reports pending work without performing the rebuild itself. */
	inspectSearchKeys?: boolean;
	now?: () => Date;
	blobs?: BlobStore;
	/**
	 * Opens the database, instead of the one the configuration names; the runtime closes it. The
	 * tests use it to run an otherwise local installation on Postgres.
	 */
	database?: () => Promise<DatabaseHandle>;
	/**
	 * Face engine to use instead of the installed models: one the caller built, or null for none.
	 * It stays the caller's to close. Omitted: the models in the configured folder, loaded by
	 * whoever needs them with `ctx.faceModels.load()`.
	 */
	faces?: FaceEngine | null;
	/**
	 * The whole provision of face models, for a caller that decides how they are fetched and
	 * loaded. The runtime closes it. Wins over `faces`.
	 */
	faceModels?: FaceProvision;
}

/** Opens storage and assembles the context shared by the HTTP server, the CLI and the MCP server. */
export async function createRuntime(
	config: AppConfig,
	overrides: RuntimeOverrides = {},
): Promise<AppRuntime> {
	await mkdir(config.dataDir, { recursive: true, mode: 0o700 });
	const database = await (overrides.database?.() ?? openDatabase(config));
	const log = overrides.log ?? createLogger(config.logLevel);
	const now = overrides.now ?? (() => new Date());
	try {
		if (!overrides.inspectSearchKeys) await ensureSearchKeys(database.db, now, log);
	} catch (error) {
		await database.close();
		throw new AppError("internal", "Could not refresh search keys", { cause: error });
	}
	const blobs =
		overrides.blobs ??
		(config.backend === "supabase" && config.supabase !== null
			? new SupabaseBlobStore(config.supabase)
			: new FsBlobStore(join(config.dataDir, "blobs")));
	const events = createEventBus();
	const faceModels =
		overrides.faceModels ??
		(overrides.faces === undefined
			? createFaceProvision({ modelDir: config.modelDir, mode: config.faceModels, log })
			: fixedFaceProvision(overrides.faces, config.modelDir));
	// The settings page shows the state of the models, download progress included.
	faceModels.onChange(() => events.publish({ type: "system" }));
	const imaging = createImagingWorker();
	const closeTasks: (() => Promise<void>)[] = [imaging.close];
	const ctx: AppContext = {
		config,
		db: database.db,
		dialect: database.dialect,
		databaseLocation: database.location,
		withSnapshot: database.withSnapshot,
		withStaging: database.withStaging,
		blobs,
		imaging,
		get faces() {
			return faceModels.engine;
		},
		faceModels,
		events,
		masterKey: loadOrCreateMasterKey(config),
		log,
		now,
		onClose(task) {
			closeTasks.push(task);
		},
	};
	return {
		ctx,
		database,
		async close() {
			try {
				const results = await Promise.allSettled(closeTasks.splice(0).map((task) => task()));
				for (const result of results) {
					if (result.status === "rejected") {
						log.warn("clean-up before closing failed", { error: result.reason });
					}
				}
				await faceModels.close();
			} finally {
				await database.close();
			}
		},
	};
}
