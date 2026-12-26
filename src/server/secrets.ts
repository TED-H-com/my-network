import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AppError } from "../shared/errors.ts";
import type { AppConfig } from "./config.ts";

const KEY_BYTES = 32;
const KEY_FILE = "master.key";

/**
 * The key that encrypts stored secrets (AI provider keys). It comes from `MYNETWORK_MASTER_KEY`
 * when set; otherwise it is generated once and kept in the data directory, readable only by the
 * owner of the process. Keeping it out of the database means a copied database file or a Supabase
 * table dump does not reveal the provider keys.
 */
export function loadOrCreateMasterKey(config: Pick<AppConfig, "masterKey" | "dataDir">): Buffer {
	if (config.masterKey !== null) {
		const key = Buffer.from(config.masterKey, "base64");
		if (key.byteLength !== KEY_BYTES) {
			throw new AppError("bad_request", "MYNETWORK_MASTER_KEY must be 32 bytes encoded as base64");
		}
		return key;
	}
	const file = join(config.dataDir, KEY_FILE);
	if (existsSync(file)) {
		const key = Buffer.from(readFileSync(file, "utf8").trim(), "base64");
		if (key.byteLength !== KEY_BYTES) {
			throw new AppError("internal", `${file} is damaged: it does not hold a 32-byte key`);
		}
		return key;
	}
	mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
	const key = randomBytes(KEY_BYTES);
	writeFileSync(file, `${key.toString("base64")}\n`, { mode: 0o600, flag: "wx" });
	chmodSync(file, 0o600);
	return key;
}

/** AES-256-GCM. Output: `v1.<iv>.<ciphertext>.<tag>`, each part base64url. */
export function encryptSecret(key: Buffer, plaintext: string): string {
	const iv = randomBytes(12);
	const cipher = createCipheriv("aes-256-gcm", key, iv);
	const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
	const tag = cipher.getAuthTag();
	return ["v1", iv, ciphertext, tag]
		.map((part) => (typeof part === "string" ? part : part.toString("base64url")))
		.join(".");
}

export function decryptSecret(key: Buffer, payload: string): string {
	const [version, iv, ciphertext, tag] = payload.split(".");
	if (version !== "v1" || iv === undefined || ciphertext === undefined || tag === undefined) {
		throw new AppError("internal", "Stored secret has an unknown format");
	}
	try {
		const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64url"));
		decipher.setAuthTag(Buffer.from(tag, "base64url"));
		return Buffer.concat([
			decipher.update(Buffer.from(ciphertext, "base64url")),
			decipher.final(),
		]).toString("utf8");
	} catch (error) {
		throw new AppError(
			"internal",
			"A stored secret cannot be decrypted. The master key differs from the one it was saved with.",
			{ cause: error },
		);
	}
}
