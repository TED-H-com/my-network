/**
 * Narrowing for values whose shape a provider decides at run time. SDK types describe what the
 * provider promises; an OpenAI-compatible server or an error body promises nothing.
 */

export function asRecord(value: unknown): Record<string, unknown> | null {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

export function asArray(value: unknown): readonly unknown[] {
	return Array.isArray(value) ? value : [];
}

export function asString(value: unknown): string | null {
	return typeof value === "string" ? value : null;
}
