import { randomUUID } from "node:crypto";
import { z } from "zod";
import { AppError } from "../../shared/errors.ts";
import { deleteAuthSecret, readAuthSecret, writeAuthSecret } from "../auth/secrets-store.ts";
import type { AppContext } from "../context.ts";
import type { Queryable } from "../db/schema.ts";
import { writeTransaction } from "../db/util.ts";

// Local coordination only. Like the installation marker, this never travels in a backup.
// Validation, leftover deletion, creation, upload, confirmation and rollback deletion
// each need a token and one request. The link and two unlinks also read the assignment.
// At most (6 x 2 + 3 x 3) exchanges x 2 attempts x 10 s = 420 s.
const duration = 10 * 60_000;
const key = "line_menu_reservation";
const reservation = z.object({ holder: z.uuid(), expires: z.int() });
const read = (db: Queryable) => readAuthSecret(db, key, reservation);

function busy(): never {
	throw new AppError("conflict", "Already working on the LINE menu.", {
		details: { reason: "line_menu_busy" },
	});
}

export type CheckReservation = (db?: Queryable) => Promise<void>;

export async function withMenuReservation<T>(
	ctx: AppContext,
	work: (check: CheckReservation) => Promise<T>,
) {
	const holder = randomUUID();
	await writeTransaction(ctx.db, async (tx) => {
		const active = await read(tx);
		const now = Date.now();
		if (active && active.expires > now) busy();
		await writeAuthSecret(
			tx,
			key,
			{ holder, expires: now + duration },
			new Date(now).toISOString(),
		);
	});
	try {
		return await work(async (db = ctx.db) => {
			const active = await read(db);
			if (active?.holder !== holder || active.expires <= Date.now()) busy();
		});
	} finally {
		await writeTransaction(ctx.db, async (tx) => {
			if ((await read(tx))?.holder === holder) await deleteAuthSecret(tx, key);
		});
	}
}
