/** Scripted reactions of the mock providers, shared by the model dialects and the Google emulator. */

export const MOCK_BODIES = ["malformed", "truncated", "refusal", "empty"] as const;

export type MockBody = (typeof MOCK_BODIES)[number];

/**
 * One scripted reaction. Each Google call or valid, authenticated model call consumes one step
 * in order. Set `hold` to pause after recording the request and before applying the reaction.
 */
export interface MockStep {
	/** HTTP status: 200 (the default), or 400 to 599 for the provider's error body for it. */
	status?: number;
	/** Sent as a `Retry-After` header, and in the error body where the provider has a field. */
	retryAfterSeconds?: number;
	/** How long to wait before answering. */
	delayMs?: number;
	/**
	 * Wait for control.release(name) or POST /__mock/release with JSON `{ "name": "..." }`.
	 * A release can arrive first. If delayMs is set too, both waits start at arrival.
	 */
	hold?: string;
	/** An answer that arrives with HTTP 200 but is not usable JSON. */
	body?: MockBody;
	/** The JSON value the model answers with. */
	value?: unknown;
	/** Override the research fixture with Messages content or Responses output items. */
	research?: { content?: unknown[]; output?: unknown[]; pauseTurn?: boolean };
	/** Turn away schema-constrained requests, as a server without that feature does. */
	rejectJsonSchema?: boolean;
}
