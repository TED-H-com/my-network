import type { BlobStore } from "./blobs/store.ts";
import type { AppConfig } from "./config.ts";
import type { DatabaseHandle } from "./db/connect.ts";
import type { Db, SqlDialect } from "./db/schema.ts";
import type { EventBus } from "./events.ts";
import type { FaceProvision } from "./face/provision.ts";
import type { FaceEngine } from "./face/types.ts";
import type { ImagingWorker } from "./imaging/worker.ts";
import type { LineTokens } from "./line/token.ts";
import type { WebhookState } from "./line/webhook-state.ts";
import type { Logger } from "./log.ts";

/**
 * Everything a request or a background job needs, built once at start and passed down explicitly.
 * There are no module-level singletons, so tests can run many isolated instances side by side.
 */
export interface AppContext {
	config: AppConfig;
	db: Db;
	dialect: SqlDialect;
	/** Where the database is, for people to read: a file, or an address without its password. */
	databaseLocation: string;
	withSnapshot: DatabaseHandle["withSnapshot"];
	withStaging: DatabaseHandle["withStaging"];
	blobs: BlobStore;
	imaging: ImagingWorker;
	/**
	 * Face detection and recognition. Null while the model files are not loaded: they may arrive
	 * while the server runs, so read this when the work is done, not once at the start.
	 */
	readonly faces: FaceEngine | null;
	/** What stands behind `faces`: its state for the owner, and the way to install the models. */
	faceModels: FaceProvision;
	/** Notifications for open browser tabs and for the job worker. */
	events: EventBus;
	/** Key that encrypts stored provider secrets. */
	masterKey: Buffer;
	lineTokens: LineTokens;
	lineWebhook: WebhookState;
	log: Logger;
	/** The clock. Tests replace it to make time-dependent behaviour deterministic. */
	now(): Date;
	/**
	 * Registers clean-up that must run when the runtime closes, before storage closes: temporary
	 * files, uploads held between two requests. Each task runs once; a failure is logged.
	 */
	onClose(task: () => Promise<void>): void;
}
