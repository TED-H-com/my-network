import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { ZodError } from "zod";
import { AppError, type ErrorCode, toErrorBody } from "../../shared/errors.ts";
import { databaseBusyError } from "../db/errors.ts";
import type { Logger } from "../log.ts";

const STATUS_TO_CODE: Record<number, ErrorCode> = {
	400: "bad_request",
	401: "unauthorized",
	403: "forbidden",
	404: "not_found",
	409: "conflict",
	413: "payload_too_large",
	415: "unsupported_media",
	429: "rate_limited",
};

/** Maps anything thrown inside a handler onto the product's error vocabulary. */
export function toAppError(error: unknown): AppError {
	const busy = databaseBusyError(error);
	if (busy) return busy;
	if (error instanceof AppError) return error;
	if (error instanceof ZodError) {
		return new AppError("bad_request", "The request does not have the expected shape", {
			details: {
				issues: error.issues.map((issue) => ({
					path: issue.path.join("."),
					message: issue.message,
				})),
			},
		});
	}
	if (error instanceof HTTPException) {
		const code = STATUS_TO_CODE[error.status];
		if (code !== undefined) return new AppError(code, error.message || code, { cause: error });
	}
	return new AppError("internal", "Something went wrong on the server", { cause: error });
}

export function errorResponse(error: unknown, c: Context, log: Logger): Response {
	const appError = toAppError(error);
	if (appError.code === "internal") {
		const path = c.req.path.startsWith("/api/import/wallet/")
			? "/api/import/wallet/[redacted]"
			: c.req.path.startsWith("/api/calendar/")
				? "/api/calendar/[redacted]"
				: c.req.path;
		log.error("request failed", { method: c.req.method, path, error: appError });
	} else if (appError.code === "busy" && appError.details?.reason !== "google_busy") {
		log.warn("database busy", { method: c.req.method });
	}
	const retryAfter = appError.details?.retryAfterSeconds;
	if (
		(appError.code === "rate_limited" || appError.code === "busy") &&
		typeof retryAfter === "number"
	) {
		c.header("Retry-After", String(retryAfter));
	}
	return c.json(toErrorBody(appError), appError.status as ContentfulStatusCode);
}
