import { createHash } from "node:crypto";
import { readFileSync, readlinkSync } from "node:fs";
import { AppError } from "../../shared/errors.ts";
import { newId } from "../../shared/ids.ts";
import {
	canCancelWork,
	type RestoreWork,
	restoreWork,
	workName,
} from "../../shared/restore-work.ts";
import type { Db, Queryable } from "../db/schema.ts";
import { isPostgres, startupTransaction, writeTransaction } from "../db/util.ts";
import { processAlive, processStart } from "../process.ts";

// Like google_busy, these reservations belong to the installation, never the ZIP.
// Only admission needs the writer lock. In particular a pooler need not keep a
// connection or a transaction open during file transfers or provider calls.
const prefix = "maintenance:";
// Remote clients can have the same PID. Reclaim only when we can check the
// owner's process here. Never assume a slow provider has finished after a TTL.
function processScope() {
	try {
		const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8");
		return createHash("sha256")
			.update(boot)
			.update(readlinkSync("/proc/self/ns/pid"))
			.digest("hex");
	} catch {
		return null;
	}
}
const scope = processScope();
const started = processStart(process.pid);

function localPrefix(db: Db) {
	const host = isPostgres(db) ? (scope ?? "unknown") : "local";
	return `${prefix}${host}:`;
}

export async function recoverWork(db: Db) {
	if (isPostgres(db) && scope === null) return;
	const local = localPrefix(db);
	const rows = await db
		.selectFrom("auth_secret")
		.select("key")
		.where("key", "like", `${local}%`)
		.execute();
	for (const { key } of rows) {
		const [owner, start] = key.slice(local.length).split(":");
		const pid = Number(owner);
		if (!Number.isSafeInteger(pid) || pid < 1 || pid > 0x7fffffff) continue;
		if (processAlive(pid, start || null)) continue;
		// Each attempt has a fresh UUID, so no new owner can inherit this key.
		await db.deleteFrom("auth_secret").where("key", "=", key).execute();
	}
}

function busy(kind: string) {
	const name = workName(kind);
	const action = canCancelWork(name)
		? "Wait for it to finish or cancel it"
		: "Wait for it to finish";
	return new AppError("conflict", `${restoreWork[name]} is pending. ${action}, then try again.`, {
		details: { reason: "restore_busy", work: name === "other" ? "other" : kind },
	});
}

export function restoreInProgress(db: Queryable) {
	return db
		.selectFrom("auth_secret")
		.select("key")
		.where("key", "like", `${prefix}%`)
		.where("value_json", "=", "restore");
}

export async function requireNoRestore(db: Queryable) {
	if (await restoreInProgress(db).executeTakeFirst()) throw busy("restore");
}

export async function requireIdle(db: Queryable) {
	const job = await db
		.selectFrom("job")
		.select("kind")
		.where("status", "in", ["queued", "running"])
		.limit(1)
		.executeTakeFirst();
	if (job) throw busy(job.kind);
	const active = await db
		.selectFrom("auth_secret")
		.select("value_json")
		.where("key", "like", `${prefix}%`)
		.orderBy("key")
		.limit(1)
		.executeTakeFirst();
	if (active) throw busy(active.value_json);
}

// A cancelled, expired or erased job can lose its row before its handler
// returns. Give each attempt its own reservation through the last write.
export async function reserveWork(db: Db, kind: string, startup = false) {
	const key = `${localPrefix(db)}${process.pid}:${started ?? ""}:${newId()}`;
	const at = new Date().toISOString();
	if (kind === "restore") {
		// A sweep can be inside its delete transaction. Report it immediately
		// and check again under the writer lock before admitting the restore.
		await requireIdle(db);
		await writeTransaction(db, async (tx) => {
			await requireIdle(tx);
			await tx
				.insertInto("auth_secret")
				.values({ key, value_json: kind, updated_at: at })
				.execute();
		});
	} else {
		// A single conditional insert takes SQLite's writer lock without
		// blocking a second connection in this process between statements.
		const insert = async (tx: Db) => {
			const result = await tx
				.insertInto("auth_secret")
				.columns(["key", "value_json", "updated_at"])
				.expression(
					tx
						.selectNoFrom((eb) => [
							eb.val(key).as("key"),
							eb.val(kind).as("value_json"),
							eb.val(at).as("updated_at"),
						])
						.where((eb) => eb.not(eb.exists(restoreInProgress(tx)))),
				)
				.executeTakeFirst();
			if (!result.numInsertedOrUpdatedRows) throw busy("restore");
		};
		if (startup) await startupTransaction(db, insert);
		else if (isPostgres(db)) await db.transaction().execute(insert);
		else await insert(db);
	}
	return async () => {
		await db.deleteFrom("auth_secret").where("key", "=", key).execute();
	};
}

export async function withWork<T>(
	db: Db,
	kind: RestoreWork,
	run: () => Promise<T>,
	startup = false,
) {
	const release = await reserveWork(db, kind, startup);
	try {
		return await run();
	} finally {
		await release();
	}
}
