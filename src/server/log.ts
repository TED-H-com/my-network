import type { AppConfig } from "./config.ts";

export type LogLevel = "debug" | "info" | "warn" | "error";

export interface Logger {
	debug(message: string, fields?: Record<string, unknown>): void;
	info(message: string, fields?: Record<string, unknown>): void;
	warn(message: string, fields?: Record<string, unknown>): void;
	error(message: string, fields?: Record<string, unknown>): void;
}

const ORDER: Record<LogLevel | "silent", number> = {
	debug: 10,
	info: 20,
	warn: 30,
	error: 40,
	silent: 99,
};

function describeError(error: unknown): unknown {
	if (!(error instanceof Error)) return error;
	const cause = error.cause === undefined ? {} : { cause: describeError(error.cause) };
	return { name: error.name, message: error.message, stack: error.stack, ...cause };
}

/**
 * One JSON object per line on stderr. stdout stays free for command output, and for the MCP stdio
 * transport, which owns stdout completely.
 */
export function createLogger(
	level: AppConfig["logLevel"],
	write: (line: string) => void = (line) => {
		process.stderr.write(line);
	},
): Logger {
	const threshold = ORDER[level];
	const emit = (at: LogLevel, message: string, fields?: Record<string, unknown>) => {
		if (ORDER[at] < threshold) return;
		const safe: Record<string, unknown> = {};
		for (const [key, value] of Object.entries(fields ?? {})) {
			safe[key] = value instanceof Error ? describeError(value) : value;
		}
		write(`${JSON.stringify({ time: new Date().toISOString(), level: at, message, ...safe })}\n`);
	};
	return {
		debug: (message, fields) => emit("debug", message, fields),
		info: (message, fields) => emit("info", message, fields),
		warn: (message, fields) => emit("warn", message, fields),
		error: (message, fields) => emit("error", message, fields),
	};
}
