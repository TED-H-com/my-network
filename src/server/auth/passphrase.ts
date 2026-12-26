import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { AppError, badRequest } from "../../shared/errors.ts";

/** Shortest passphrase accepted. Length is the only rule: no forced digits or symbols. */
export const PASSPHRASE_MIN_LENGTH = 10;
const PASSPHRASE_MAX_BYTES = 1024;

export interface ScryptCost {
	N: number;
	r: number;
	p: number;
}

/**
 * The scrypt cost OWASP's password storage guidance recommends: about 128 MiB of memory per check.
 * Measured on the development machine: about 0.36 s.
 */
export const DEFAULT_COST: ScryptCost = { N: 2 ** 17, r: 8, p: 1 };

/** A hash together with everything needed to check a passphrase against it later. */
export const storedPassphraseSchema = z.object({
	algorithm: z.literal("scrypt"),
	N: z
		.number()
		.int()
		.min(2 ** 10)
		.max(2 ** 20),
	r: z.number().int().min(1).max(32),
	p: z.number().int().min(1).max(16),
	salt: z.string().min(1),
	hash: z.string().min(1),
});
export type StoredPassphrase = z.infer<typeof storedPassphraseSchema>;

/**
 * The same passphrase typed on a phone and on a desktop keyboard must hash alike, so full-width
 * and composed forms are folded before hashing.
 */
function canonical(passphrase: string): string {
	return passphrase.normalize("NFKC");
}

/** Throws unless the passphrase is long enough to be worth hashing. */
export function assertAcceptablePassphrase(passphrase: string): void {
	const length = [...canonical(passphrase)].length;
	if (length < PASSPHRASE_MIN_LENGTH) {
		throw badRequest(`The passphrase needs at least ${PASSPHRASE_MIN_LENGTH} characters`, {
			reason: "passphrase_too_short",
			minLength: PASSPHRASE_MIN_LENGTH,
		});
	}
	if (Buffer.byteLength(canonical(passphrase), "utf8") > PASSPHRASE_MAX_BYTES) {
		throw badRequest("The passphrase is too long", { reason: "passphrase_too_long" });
	}
}

// One derivation at a time for the whole process, on purpose: each one holds about 128 MiB, and
// memory is a property of the process, not of one runtime.
export const MAX_SCRYPT_WAITING = 4;
let inFlight = 0;
let gate: Promise<unknown> = Promise.resolve();

export function assertScryptAvailable(): void {
	if (inFlight >= 1 + MAX_SCRYPT_WAITING) {
		throw new AppError("rate_limited", "Too many passphrase checks. Try again shortly.", {
			details: { retryAfterSeconds: 3 },
		});
	}
}

function derive(
	passphrase: string,
	salt: Buffer,
	cost: ScryptCost,
	signal?: AbortSignal,
): Promise<Buffer> {
	assertScryptAvailable();
	inFlight++;
	const run = () =>
		new Promise<Buffer>((resolve, reject) => {
			if (signal?.aborted) throw badRequest("Cancelled");
			scrypt(
				canonical(passphrase),
				salt,
				32,
				{ N: cost.N, r: cost.r, p: cost.p, maxmem: 256 * cost.N * cost.r },
				(error, key) => {
					if (signal?.aborted) reject(badRequest("Cancelled"));
					else if (error === null) resolve(key);
					else reject(error);
				},
			);
		});
	const result = gate.then(run).finally(() => {
		inFlight--;
	});
	gate = result.catch(() => undefined);
	return result;
}

export async function hashPassphrase(
	passphrase: string,
	cost: ScryptCost = DEFAULT_COST,
	signal?: AbortSignal,
): Promise<StoredPassphrase> {
	const salt = randomBytes(16);
	const hash = await derive(passphrase, salt, cost, signal);
	return {
		algorithm: "scrypt",
		N: cost.N,
		r: cost.r,
		p: cost.p,
		salt: salt.toString("base64"),
		hash: hash.toString("base64"),
	};
}

export async function verifyPassphrase(
	stored: StoredPassphrase,
	passphrase: string,
	signal?: AbortSignal,
): Promise<boolean> {
	// An over-long input cannot be the passphrase, and must not be fed to the hash either.
	if (Buffer.byteLength(canonical(passphrase), "utf8") > PASSPHRASE_MAX_BYTES) return false;
	const expected = Buffer.from(stored.hash, "base64");
	const actual = await derive(passphrase, Buffer.from(stored.salt, "base64"), stored, signal);
	return actual.byteLength === expected.byteLength && timingSafeEqual(actual, expected);
}
