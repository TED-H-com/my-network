import SqliteDatabase from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { AppError } from "../../shared/errors.ts";
import { toAppError } from "./errors.ts";

describe("SQLite errors", () => {
	it.each(["SQLITE_BUSY", "SQLITE_BUSY_SNAPSHOT"])("maps %s to busy", (code) => {
		const error = new SqliteDatabase.SqliteError("database is locked", code);
		expect(toAppError(error)).toMatchObject({
			code: "busy",
			status: 503,
			message: "Another My Network process is writing to the database. Try again in a moment.",
			details: { retryAfterSeconds: 3 },
		});
	});

	it("finds a busy writer through an AppError and its nested cause", () => {
		const cause = new SqliteDatabase.SqliteError("database is locked", "SQLITE_BUSY");
		const wrapped = new AppError("internal", "Migration failed", {
			cause: new Error("Could not write", { cause }),
		});
		expect(toAppError(wrapped).code).toBe("busy");
	});

	it.each(["SQLITE_LOCKED", "SQLITE_CONSTRAINT", "SQLITE_BUSYNESS"])(
		"keeps %s internal",
		(code) => {
			const error = new SqliteDatabase.SqliteError("database is locked", code);
			expect(toAppError(error).code).toBe("internal");
		},
	);

	it("stops at a cycle in the cause chain", () => {
		const error = new Error("database is locked");
		error.cause = error;
		expect(toAppError(error).code).toBe("internal");
	});
});
