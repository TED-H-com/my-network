import { AppError } from "./errors.ts";

/**
 * Why a background step failed, as it is kept with a card. The code and reason are fixed words
 * the client can put into the owner's language; the message is the original wording, for the
 * detail view and for a bug report.
 */
export interface StoredFailure {
	/** An `ErrorCode`, e.g. `upstream_failed`. */
	code: string;
	/** Narrows the code where there is more to say, e.g. `auth` or `truncated`. */
	reason: string | null;
	message: string;
}

const MAX_MESSAGE_LENGTH = 500;
const WORD = /^[a-z][a-z0-9_]*$/;
const STORED = /^([a-z][a-z0-9_]*)(?:\/([a-z][a-z0-9_]*))?: ([\s\S]*)$/;

/** Reduces whatever was thrown to what is worth keeping. Never includes a stack trace. */
export function describeFailure(error: unknown): StoredFailure {
	if (error instanceof AppError) {
		const reason = error.details?.reason;
		return {
			code: error.code,
			reason: typeof reason === "string" && WORD.test(reason) ? reason : null,
			message: error.message,
		};
	}
	return {
		code: "internal",
		reason: null,
		message: error instanceof Error ? error.message : "Unknown error",
	};
}

/** One line of text: `code: message` or `code/reason: message`. */
export function formatFailure(failure: StoredFailure): string {
	const head = failure.reason === null ? failure.code : `${failure.code}/${failure.reason}`;
	const message = failure.message.replace(/\s+/g, " ").trim();
	const shown =
		message.length > MAX_MESSAGE_LENGTH ? `${message.slice(0, MAX_MESSAGE_LENGTH - 1)}…` : message;
	return `${head}: ${shown}`;
}

/** Reads a stored line back. Empty text is "no failure"; anything else unrecognised is shown as is. */
export function parseFailure(text: string): StoredFailure | null {
	if (text.trim() === "") return null;
	const match = STORED.exec(text);
	if (match === null) return { code: "internal", reason: null, message: text };
	return { code: match[1] ?? "internal", reason: match[2] ?? null, message: match[3] ?? "" };
}
