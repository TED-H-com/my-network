import type { BlobStore } from "./blobs/store.ts";
import type { AppConfig } from "./config.ts";
import type { Db, SqlDialect } from "./db/schema.ts";
import type { Logger } from "./log.ts";

/**
 * Everything a request or a background job needs, built once at start and passed down explicitly.
 * There are no module-level singletons, so tests can run many isolated instances side by side.
 */
export interface AppContext {
	config: AppConfig;
	db: Db;
	dialect: SqlDialect;
	blobs: BlobStore;
	/** Key that encrypts stored provider secrets. */
	masterKey: Buffer;
	log: Logger;
	/** The clock. Tests replace it to make time-dependent behaviour deterministic. */
	now(): Date;
}
