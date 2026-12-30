/**
 * The browser shares these schemas, and Safari before 18 has no `URL.parse` (Safari 16 has no
 * `URL.canParse` either), so parse with the constructor and return null instead of throwing.
 */
export function parseUrl(value: string): URL | null {
	try {
		return new URL(value);
	} catch {
		return null;
	}
}
