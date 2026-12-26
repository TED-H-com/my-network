import { AppError } from "../../shared/errors.ts";
import { nowIso } from "../../shared/ids.ts";
import type { AppContext } from "../context.ts";
import type { BlobTable, Queryable } from "../db/schema.ts";
import { sha256Hex } from "./store.ts";

export interface NewBlob {
	bytes: Uint8Array;
	mime: string;
	width?: number;
	height?: number;
}

/**
 * Stores bytes and records them in the `blob` table. Bytes go to the store first: if the process
 * dies in between, the result is an unreferenced object that `doctor` can sweep, never a database
 * row that points at nothing.
 */
export async function saveBlob(
	ctx: Pick<AppContext, "blobs" | "now">,
	db: Queryable,
	blob: NewBlob,
): Promise<string> {
	const sha256 = sha256Hex(blob.bytes);
	const at = nowIso(ctx.now());
	await ctx.blobs.put(sha256, blob.bytes, blob.mime);
	// Storing the same bytes again refreshes the timestamp. The sweep of unreferenced blobs skips
	// recent ones, so a blob stored for a record that is about to be written is never collected.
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
