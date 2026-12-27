/**
 * One error vocabulary for the whole product. The HTTP layer, the CLI, the MCP server and the web
 * client all speak these codes, so a failure reads the same wherever it surfaces.
 */
export const ERROR_CODES = [
	"bad_request",
	"unauthorized",
	"forbidden",
	"not_found",
	"conflict",
	"payload_too_large",
	"unsupported_media",
	"rate_limited",
	"quota_exceeded",
	"not_configured",
	"upstream_failed",
	"busy",
	"upstream_timeout",
	"internal",
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

export const HTTP_STATUS: Readonly<Record<ErrorCode, number>> = {
	bad_request: 400,
	unauthorized: 401,
	forbidden: 403,
	not_found: 404,
	conflict: 409,
	payload_too_large: 413,
	unsupported_media: 415,
	rate_limited: 429,
	quota_exceeded: 429,
	not_configured: 409,
	upstream_failed: 502,
	busy: 503,
	upstream_timeout: 504,
	internal: 500,
};

export interface AppErrorOptions {
	cause?: unknown;
	/** Machine-readable context that is safe to show to the owner (never secrets). */
	details?: Record<string, unknown>;
}

export class AppError extends Error {
	readonly code: ErrorCode;
	readonly details: Record<string, unknown> | undefined;

	constructor(code: ErrorCode, message: string, options: AppErrorOptions = {}) {
		super(message, options.cause === undefined ? undefined : { cause: options.cause });
		this.name = "AppError";
		this.code = code;
		this.details = options.details;
	}

	get status(): number {
		return HTTP_STATUS[this.code];
	}
}

export interface ErrorBody {
	error: {
		code: ErrorCode;
		message: string;
		details?: Record<string, unknown>;
	};
}

export function toErrorBody(error: AppError): ErrorBody {
	return {
		error: {
			code: error.code,
			message: error.message,
			...(error.details === undefined ? {} : { details: error.details }),
		},
	};
}

export function notFound(what: string, id?: string): AppError {
	return new AppError(
		"not_found",
		id === undefined ? `${what} not found` : `${what} ${id} not found`,
	);
}

export function badRequest(message: string, details?: Record<string, unknown>): AppError {
	return new AppError("bad_request", message, details === undefined ? {} : { details });
}
