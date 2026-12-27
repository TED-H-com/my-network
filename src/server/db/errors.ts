import { AppError } from "../../shared/errors.ts";

/** Migrations and other layers can wrap the driver's error, even in an AppError. */
export function sqliteBusyError(error: unknown): AppError | undefined {
	const seen = new Set<object>();
	let current = error;
	while (typeof current === "object" && current !== null && !seen.has(current)) {
		seen.add(current);
		const code = "code" in current ? current.code : undefined;
		if (code === "SQLITE_BUSY" || (typeof code === "string" && code.startsWith("SQLITE_BUSY_"))) {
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
