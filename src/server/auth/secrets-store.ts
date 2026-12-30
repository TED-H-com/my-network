import type { z } from "zod";
import { AppError } from "../../shared/errors.ts";
import type { Queryable } from "../db/schema.ts";

/**
 * Reads and writes rows of `auth_secret`: the passphrase hash, setup code and device signing key.
 * They never leave the installation. They are not part of a backup, and no API returns them.
 */
export type AuthSecretKey =
	| "passphrase"
	| "setup_code"
	| "device_key"
	| "google_state"
	| "line_installation"
	| "line_menu_reservation";

export async function readAuthSecret<T>(
	db: Queryable,
	key: AuthSecretKey,
	schema: z.ZodType<T>,
): Promise<T | null> {
	const row = await db
		.selectFrom("auth_secret")
		.select("value_json")
		.where("key", "=", key)
		.executeTakeFirst();
	if (row === undefined) return null;
	let value: unknown;
	try {
		value = JSON.parse(row.value_json);
	} catch (error) {
		throw new AppError("internal", `The stored login secret "${key}" is damaged`, { cause: error });
	}
	const parsed = schema.safeParse(value);
	if (!parsed.success) {
		throw new AppError("internal", `The stored login secret "${key}" is damaged`, {
			cause: parsed.error,
		});
	}
	return parsed.data;
}

export async function writeAuthSecret(
	db: Queryable,
	key: AuthSecretKey,
	value: unknown,
	at: string,
): Promise<void> {
	const value_json = JSON.stringify(value);
	await db
		.insertInto("auth_secret")
		.values({ key, value_json, updated_at: at })
		.onConflict((conflict) => conflict.column("key").doUpdateSet({ value_json, updated_at: at }))
		.execute();
}

export async function deleteAuthSecret(db: Queryable, key: AuthSecretKey): Promise<void> {
	await db.deleteFrom("auth_secret").where("key", "=", key).execute();
}
