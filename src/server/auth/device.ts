import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { AppError } from "../../shared/errors.ts";
import type { Queryable } from "../db/schema.ts";
import { readAuthSecret, writeAuthSecret } from "./secrets-store.ts";

export const DEVICE_COOKIE = "mn_device";
export const DEVICE_MAX_AGE_SECONDS = 365 * 86_400;
const keySchema = z.string().regex(/^[a-f0-9]{64}$/);
const newKey = () => randomBytes(32).toString("hex");

export async function rotateDeviceKey(db: Queryable, at: string): Promise<void> {
	await writeAuthSecret(db, "device_key", newKey(), at);
}

async function loadOrCreateDeviceKey(db: Queryable, at: string): Promise<string> {
	const stored = await readAuthSecret(db, "device_key", keySchema);
	if (stored !== null) return stored;
	// Concurrent first sign-ins must all use the winning key, including across server processes.
	await db
		.insertInto("auth_secret")
		.values({ key: "device_key", value_json: JSON.stringify(newKey()), updated_at: at })
		.onConflict((conflict) => conflict.column("key").doNothing())
		.execute();
	const key = await readAuthSecret(db, "device_key", keySchema);
	if (key === null) throw new AppError("internal", "The device key could not be saved");
	return key;
}

function sign(key: string, payload: string): Buffer {
	return createHmac("sha256", Buffer.from(key, "hex")).update(payload).digest();
}

/** A fresh identifier on each sign-in. This cookie only selects a limit, never a principal. */
export async function issueDeviceCookie(db: Queryable, now: Date): Promise<string> {
	const key = await loadOrCreateDeviceKey(db, now.toISOString());
	const payload = `${randomBytes(16).toString("hex")}.${now.getTime()}`;
	return `${payload}.${sign(key, payload).toString("hex")}`;
}

export async function verifiedDeviceId(
	db: Queryable,
	cookie: string | undefined,
	nowMs: number,
): Promise<string | null> {
	if (cookie === undefined) return null;
	const match = /^([a-f0-9]{32})\.(0|[1-9]\d{0,15})\.([a-f0-9]{64})$/.exec(cookie);
	if (match === null) return null;
	const [, id, issued, signature] = match;
	if (!id || !issued || !signature) return null;
	const age = nowMs - Number(issued);
	if (age < 0 || age >= DEVICE_MAX_AGE_SECONDS * 1000) return null;
	// Read through to storage so a reset in a separate CLI process takes effect immediately.
	const key = await readAuthSecret(db, "device_key", keySchema);
	if (key === null) return null;
	const expected = sign(key, `${id}.${issued}`);
	return timingSafeEqual(expected, Buffer.from(signature, "hex")) ? id : null;
}
