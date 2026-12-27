import { AppError } from "../../shared/errors.ts";
import { nowIso } from "../../shared/ids.ts";
import type { AppContext } from "../context.ts";
import type { BlobTable, Queryable, Tx } from "../db/schema.ts";
import { isPostgres } from "../db/util.ts";
import { type BlobStore, sha256Hex } from "./store.ts";

export interface NewBlob {
	bytes: Uint8Array;
	mime: string;
	width?: number;
	height?: number;
}

// better-sqlite3 waits synchronously. A second runtime on this event loop must
// yield instead of blocking the first one's file deletion and commit. The DB
// still arbitrates across processes, and Postgres already waits asynchronously.
const sqliteWriters = new Map<string, Promise<unknown>>();

async function withBlobWrite<T>(
	db: Queryable,
	store: BlobStore,
	write: () => Promise<T>,
): Promise<T> {
	if (db.isTransaction || isPostgres(db)) return write();
	const previous = sqliteWriters.get(store.location);
	const pending = previous ? previous.then(write, write) : write();
	sqliteWriters.set(store.location, pending);
	try {
		return await pending;
	} finally {
		if (sqliteWriters.get(store.location) === pending) sqliteWriters.delete(store.location);
	}
}

export function blobTransaction<T>(
	ctx: Pick<AppContext, "db" | "blobs">,
	work: (tx: Tx) => Promise<T>,
): Promise<T> {
	return withBlobWrite(ctx.db, ctx.blobs, () => ctx.db.transaction().execute(work));
}

/**
 * Put bytes first so a crash before the upsert leaves at most an unclaimed object.
 * A duplicate put can reuse bytes that a sweep is about to delete. The upsert waits
 * for any such delete to commit, then refreshes the grace period until the caller
 * attaches the image. Check after that barrier and replace missing bytes before
 * returning the key, so the caller never commits a reference to a swept image.
 */
export async function saveBlob(
	ctx: Pick<AppContext, "blobs" | "now">,
	db: Queryable,
	blob: NewBlob,
): Promise<string> {
	const sha256 = sha256Hex(blob.bytes);
	await ctx.blobs.put(sha256, blob.bytes, blob.mime);
	await withBlobWrite(db, ctx.blobs, async () => {
		const at = nowIso(ctx.now());
		await db
			.insertInto("blob")
			.values({
				sha256,
				size: blob.bytes.byteLength,
				mime: blob.mime,
				width: blob.width ?? null,
				height: blob.height ?? null,
				created_at: at,
			})
			.onConflict((conflict) => conflict.column("sha256").doUpdateSet({ created_at: at }))
			.execute();
	});
	if (!(await ctx.blobs.exists(sha256))) {
		await ctx.blobs.put(sha256, blob.bytes, blob.mime);
	}
	return sha256;
}

export async function findBlob(db: Queryable, sha256: string): Promise<BlobTable | undefined> {
	return db.selectFrom("blob").selectAll().where("sha256", "=", sha256).executeTakeFirst();
}

export async function readBlob(
	ctx: Pick<AppContext, "blobs" | "db">,
	sha256: string,
): Promise<{ meta: BlobTable; bytes: Buffer }> {
	const meta = await findBlob(ctx.db, sha256);
	if (meta === undefined) throw new AppError("not_found", "Image not found");
	return { meta, bytes: await ctx.blobs.get(sha256) };
}
