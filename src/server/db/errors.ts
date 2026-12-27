import { AppError } from "../../shared/errors.ts";
import type { SqlDialect } from "./schema.ts";

/** Migrations and other layers can wrap the driver's error, even in an AppError. */
export function databaseBusyError(error: unknown): AppError | undefined {
	const seen = new Set<object>();
	let current = error;
	while (typeof current === "object" && current !== null && !seen.has(current)) {
		seen.add(current);
		const code = "code" in current ? current.code : undefined;
		// Postgres can cancel the wait for the installation writer lock at statement_timeout.
		if (
			code === "57014" ||
			code === "SQLITE_BUSY" ||
			(typeof code === "string" && code.startsWith("SQLITE_BUSY_"))
		) {
			return new AppError(
				"busy",
				"Another My Network process is writing to the database. Try again in a moment.",
				{ cause: error, details: { retryAfterSeconds: 3 } },
			);
		}
		current = "cause" in current ? current.cause : undefined;
	}
	return undefined;
}

// Postgres serialization, deadlock, lock unavailable, shutdown/restart and socket errors.
const TRANSIENT_CODES = new Set([
	"40001",
	"40P01",
	"55P03",
	"57P01",
	"57P02",
	"57P03",
	"ECONNRESET",
	"ECONNREFUSED",
	"EPIPE",
	"ETIMEDOUT",
]);

/** Only for writes safe to repeat even if the connection was lost during COMMIT. */
export function transientWriteError(error: unknown, dialect: SqlDialect): boolean {
	if (databaseBusyError(error)) return true;
	if (error instanceof AppError) return error.code === "busy";
	if (typeof error !== "object" || error === null) return false;
	if ("code" in error && typeof error.code === "string") {
		return TRANSIENT_CODES.has(error.code) || /^08[A-Z0-9]{3}$/.test(error.code);
	}
	// pg also reports a disconnected client and pool timeouts as plain, uncoded Errors.
	return dialect === "postgres" && error instanceof Error && error.name === "Error";
}
