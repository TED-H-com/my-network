import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { AppError } from "../shared/errors.ts";
import { type BlobStore, FsBlobStore } from "./blobs/store.ts";
import { SupabaseBlobStore } from "./blobs/supabase.ts";
import type { AppConfig } from "./config.ts";
import type { AppContext } from "./context.ts";
import { type DatabaseHandle, openDatabase } from "./db/connect.ts";
import { repairStoredPairs } from "./domain/review-pairs.ts";
import { ensureSearchKeys } from "./domain/search-keys.ts";
import { createEventBus } from "./events.ts";
import { createFaceProvision, type FaceProvision, fixedFaceProvision } from "./face/provision.ts";
import type { FaceEngine } from "./face/types.ts";
import { createImagingWorker } from "./imaging/worker.ts";
import { recoverWork } from "./jobs/maintenance.ts";
import { LineTokens } from "./line/token.ts";
import { WebhookState } from "./line/webhook-state.ts";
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
	const masterKey = loadOrCreateMasterKey(config);
	const log = overrides.log ?? createLogger(config.logLevel);
	const now = overrides.now ?? (() => new Date());
	// Register each resource as soon as we own it. A failed start unwinds the same
	// stack as a normal shutdown, even if one of the close methods fails.
	const closeTasks = closeStack();
	const close = closeTasks.close;
	function onClose(task: () => Promise<void>) {
		closeTasks.defer(async () => {
			try {
				await task();
			} catch (error) {
				log.warn("clean-up before closing failed", { error });
			}
		});
	}

	const database = await (overrides.database?.() ?? openDatabase(config));
	closeTasks.defer(() => database.close());
	try {
		if (!overrides.inspectSearchKeys) {
			await recoverWork(database.db);
			await ensureSearchKeys(database.db, now, log).catch((cause: unknown) => {
				throw new AppError("internal", "Could not refresh search keys", { cause });
			});
			await repairStoredPairs(database.db, now, log);
		}
		const blobs: BlobStore =
			overrides.blobs ??
			(config.backend === "supabase" && config.supabase !== null
				? new SupabaseBlobStore(config.supabase)
				: new FsBlobStore(join(config.dataDir, "blobs")));
		if (blobs.close) closeTasks.defer(blobs.close.bind(blobs));
		const events = createEventBus();
		const faceModels =
			overrides.faceModels ??
			(overrides.faces === undefined
				? createFaceProvision({ modelDir: config.modelDir, mode: config.faceModels, log })
				: fixedFaceProvision(overrides.faces, config.modelDir));
		closeTasks.defer(() => faceModels.close());
		// The settings page shows the state of the models, download progress included.
		faceModels.onChange(() => events.publish({ type: "system" }));
		const imaging = createImagingWorker();
		onClose(imaging.close);
		const lineTokens = new LineTokens();
		closeTasks.defer(() => lineTokens.clear());
		const lineWebhook = new WebhookState(now().toISOString());
		onClose(() => lineWebhook.idle());
		const ctx: AppContext = {
			lineTokens,
			lineWebhook,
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
			masterKey,
			log,
			now,
			onClose,
		};
		return { ctx, database, close };
	} catch (error) {
		await close().catch((cause: unknown) => {
			log.warn("could not close a resource after startup failed", { error: cause });
		});
		throw error;
	}
}

/**
 * Close tasks that run last registered first, like AsyncDisposableStack, which Node 22 lacks.
 * Every task runs even when an earlier one fails. A second `close` waits for the first and
 * then resolves, so only the first caller sees a failure.
 */
function closeStack() {
	const tasks: (() => Promise<void> | void)[] = [];
	let closing: Promise<void> | undefined;
	async function run(): Promise<void> {
		const errors: unknown[] = [];
		for (let task = tasks.pop(); task !== undefined; task = tasks.pop()) {
			try {
				await task();
			} catch (error) {
				errors.push(error);
			}
		}
		if (errors.length === 1) throw errors[0];
		if (errors.length > 1)
			throw new AggregateError(errors, "Several resources could not be closed");
	}
	return {
		defer(task: () => Promise<void> | void): void {
			if (closing !== undefined) throw new Error("The runtime is already closed");
			tasks.push(task);
		},
		close(): Promise<void> {
			if (closing !== undefined) return closing.catch(() => {});
			closing = run();
			return closing;
		},
	};
}
