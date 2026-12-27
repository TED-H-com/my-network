import { createHash, randomInt, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { AppError } from "../../shared/errors.ts";
import type { AppConfig } from "../config.ts";
import type { Db, Queryable } from "../db/schema.ts";
import { rotateDeviceKey } from "./device.ts";
import {
	assertAcceptablePassphrase,
	DEFAULT_COST,
	hashPassphrase,
	type ScryptCost,
	storedPassphraseSchema,
	verifyPassphrase,
} from "./passphrase.ts";
import { deleteAuthSecret, readAuthSecret, writeAuthSecret } from "./secrets-store.ts";
import { deleteSessions } from "./sessions.ts";

/**
 * How the owner proves who they are: a passphrase kept by this installation, or the password of
 * one named account in the Supabase project the data lives in.
 */
export type LoginMethod = "passphrase" | "supabase";

export function loginMethod(config: Pick<AppConfig, "backend" | "supabase">): LoginMethod {
	return config.backend === "supabase" && config.supabase?.ownerEmail != null
		? "supabase"
		: "passphrase";
}

const setupCodeSchema = z.object({ hash: z.string(), createdAt: z.string() });

// Crockford's alphabet: no I, L, O or U, so a code read aloud or copied by hand stays unambiguous.
const CODE_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const CODE_LENGTH = 12;

/** Upper-cases, drops separators and reads the look-alikes (O as 0, I and L as 1) as meant. */
export function normalizeSetupCode(input: string): string {
	return input
		.toUpperCase()
		.replace(/[^0-9A-Z]/g, "")
		.replace(/O/g, "0")
		.replace(/[IL]/g, "1");
}

const sha256 = (text: string): Buffer => createHash("sha256").update(text, "utf8").digest();

export async function hasPassphrase(db: Queryable): Promise<boolean> {
	const row = await db
		.selectFrom("auth_secret")
		.select("key")
		.where("key", "=", "passphrase")
		.executeTakeFirst();
	return row !== undefined;
}

/**
 * Makes a new one-time setup code and returns it formatted as `XXXX-XXXX-XXXX` (60 random bits).
 * Any earlier code stops working. Only its hash is stored.
 *
 * The code exists because the app is reachable on the network before a passphrase exists: without
 * it, whoever opened the page first would own the installation. It is shown where only the person
 * who runs the server can read it, the terminal or the container log.
 */
export async function issueSetupCode(db: Queryable, at: string): Promise<string> {
	let code = "";
	for (let index = 0; index < CODE_LENGTH; index++) {
		code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
	}
	await writeAuthSecret(
		db,
		"setup_code",
		{ hash: sha256(code).toString("hex"), createdAt: at },
		at,
	);
	return `${code.slice(0, 4)}-${code.slice(4, 8)}-${code.slice(8)}`;
}

async function setupCodeMatches(db: Queryable, code: string): Promise<boolean> {
	const stored = await readAuthSecret(db, "setup_code", setupCodeSchema);
	if (stored === null) return false;
	const expected = Buffer.from(stored.hash, "hex");
	const actual = sha256(normalizeSetupCode(code));
	return expected.byteLength === actual.byteLength && timingSafeEqual(expected, actual);
}

/** Stores a new passphrase. Whoever calls this has already established that the owner asks. */
export async function setPassphrase(
	db: Queryable,
	at: string,
	passphrase: string,
	cost: ScryptCost = DEFAULT_COST,
): Promise<void> {
	assertAcceptablePassphrase(passphrase);
	await writeAuthSecret(db, "passphrase", await hashPassphrase(passphrase, cost), at);
	await deleteAuthSecret(db, "setup_code");
}

/**
 * First-run setup: the setup code plus a passphrase of the owner's choosing. Returns false when the
 * code is wrong. Fails when a passphrase already exists; the code cannot be used to replace one.
 */
export async function completeSetup(
	db: Db,
	at: string,
	input: { code: string; passphrase: string },
	cost: ScryptCost = DEFAULT_COST,
	signal?: AbortSignal,
): Promise<boolean> {
	if (await hasPassphrase(db)) {
		throw new AppError("conflict", "This installation already has a passphrase", {
			details: { reason: "already_set_up" },
		});
	}
	if (!(await setupCodeMatches(db, input.code))) return false;
	assertAcceptablePassphrase(input.passphrase);
	// Hashing takes a third of a second: done before the transaction, checked again inside it.
	const stored = await hashPassphrase(input.passphrase, cost, signal);
	return db.transaction().execute(async (tx) => {
		if (await hasPassphrase(tx)) {
			throw new AppError("conflict", "This installation already has a passphrase", {
				details: { reason: "already_set_up" },
			});
		}
		if (!(await setupCodeMatches(tx, input.code))) return false;
		await writeAuthSecret(tx, "passphrase", stored, at);
		await deleteAuthSecret(tx, "setup_code");
		return true;
	});
}

export async function checkPassphrase(
	db: Queryable,
	passphrase: string,
	signal?: AbortSignal,
): Promise<boolean> {
	const stored = await readAuthSecret(db, "passphrase", storedPassphraseSchema);
	if (stored === null) return false;
	return verifyPassphrase(stored, passphrase, signal);
}

/**
 * Replaces the passphrase after checking the current one. Returns false when the current one is
 * wrong. Every other device is signed out: a changed passphrase must end sessions opened with the
 * old one.
 */
export async function changePassphrase(
	db: Db,
	at: string,
	input: { current: string; next: string; keepSessionId?: string },
	cost: ScryptCost = DEFAULT_COST,
	signal?: AbortSignal,
): Promise<boolean> {
	assertAcceptablePassphrase(input.next);
	if (!(await checkPassphrase(db, input.current, signal))) return false;
	const stored = await hashPassphrase(input.next, cost, signal);
	await db.transaction().execute(async (tx) => {
		await writeAuthSecret(tx, "passphrase", stored, at);
		await deleteSessions(tx, input.keepSessionId);
	});
	return true;
}

/**
 * For a forgotten passphrase, run from a shell on the server: removes the passphrase, signs every
 * device out and returns a fresh setup code. API tokens keep working; contacts are untouched.
 */
export async function resetPassphrase(db: Db, at: string): Promise<string> {
	return db.transaction().execute(async (tx) => {
		await deleteAuthSecret(tx, "passphrase");
		await rotateDeviceKey(tx, at);
		await deleteSessions(tx);
		return issueSetupCode(tx, at);
	});
}
