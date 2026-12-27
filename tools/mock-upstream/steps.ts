/** Scripted reactions of the mock providers, shared by the model dialects and the Google emulator. */

export const MOCK_BODIES = ["malformed", "truncated", "refusal", "empty"] as const;

export type MockBody = (typeof MOCK_BODIES)[number];

/**
 * One scripted reaction. Each model call that passes authentication and validation consumes one
 * step, in order; calls the mock turns away itself leave the script untouched.
 */
export interface MockStep {
	/** HTTP status: 200 (the default), or 400 to 599 for the provider's error body for it. */
	status?: number;
	/** Sent as a `Retry-After` header, and in the error body where the provider has a field. */
	retryAfterSeconds?: number;
	/** How long to wait before answering. */
	delayMs?: number;
	/** An answer that arrives with HTTP 200 but is not usable JSON. */
	body?: MockBody;
	/** The JSON value the model answers with. */
	value?: unknown;
	/** Turn away schema-constrained requests, as a server without that feature does. */
	rejectJsonSchema?: boolean;
}
