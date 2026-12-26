/** Small, provider-independent helpers for the mock upstream. */

export function asRecord(value: unknown): Record<string, unknown> | null {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

export function asArray(value: unknown): unknown[] {
	return Array.isArray(value) ? value : [];
}

export function asString(value: unknown): string | null {
	return typeof value === "string" ? value : null;
}

/**
 * The smallest value that satisfies a JSON Schema: empty strings and arrays, `false`, zero, the
 * first enum member, and for objects only the required properties, recursively. It covers the
 * keywords the product's schemas use plus `const`, `anyOf`/`oneOf` and `minItems`; references
 * are not resolved and yield `null`.
 */
export function minimalValue(schema: unknown): unknown {
	const node = asRecord(schema);
	if (node === null) return null;
	const members = asArray(node.enum);
	if (members.length > 0) return members[0];
	if ("const" in node) return node.const;
	const alternatives = [...asArray(node.anyOf), ...asArray(node.oneOf)];
	if (alternatives.length > 0) return minimalValue(alternatives[0]);

	const type = Array.isArray(node.type) ? node.type[0] : node.type;
	if (type === "object" || (type === undefined && asRecord(node.properties) !== null)) {
		const properties = asRecord(node.properties) ?? {};
		const required = new Set(asArray(node.required));
		const value: Record<string, unknown> = {};
		// Schema order, so the answer reads like one a model constrained by the schema would give.
		for (const [key, child] of Object.entries(properties)) {
			if (required.has(key)) value[key] = minimalValue(child);
		}
		return value;
	}
	if (type === "array") {
		const count = typeof node.minItems === "number" && node.minItems > 0 ? node.minItems : 0;
		return Array.from({ length: Math.floor(count) }, () => minimalValue(node.items));
	}
	if (type === "string") return "";
	if (type === "boolean") return false;
	if (type === "integer" || type === "number") return 0;
	return null;
}

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

/** Decodes strict base64; null for anything a lenient decoder would silently repair. */
export function decodeBase64(data: unknown): Buffer | null {
	if (typeof data !== "string" || data.length === 0 || data.length % 4 !== 0) return null;
	if (!BASE64.test(data)) return null;
	return Buffer.from(data, "base64");
}

function startsWith(bytes: Buffer, signature: readonly number[], offset = 0): boolean {
	return signature.every((byte, index) => bytes[offset + index] === byte);
}

/** The media type the bytes themselves announce, for the formats the product sends. */
export function sniffImageType(bytes: Buffer): string | null {
	if (startsWith(bytes, [0xff, 0xd8, 0xff])) return "image/jpeg";
	if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
	if (startsWith(bytes, [0x47, 0x49, 0x46, 0x38])) return "image/gif";
	if (
		startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) &&
		startsWith(bytes, [0x57, 0x45, 0x42, 0x50], 8)
	) {
		return "image/webp";
	}
	return null;
}

export interface InlineImage {
	mediaType: string;
	bytes: number;
}

/**
 * Checks one inline image the way a provider would: an accepted media type, strict base64, and
 * bytes that are what the media type says. Returns the image or the reason it is rejected.
 */
export function readInlineImage(
	mediaType: unknown,
	data: unknown,
	accepted: readonly string[],
): InlineImage | string {
	if (typeof mediaType !== "string" || !accepted.includes(mediaType)) {
		return `unsupported image media type; expected one of ${accepted.join(", ")}`;
	}
	const bytes = decodeBase64(data);
	if (bytes === null) return "image data is not valid base64";
	const actual = sniffImageType(bytes);
	if (actual !== null && actual !== mediaType) {
		return `image data is ${actual} but the media type says ${mediaType}`;
	}
	return { mediaType, bytes: bytes.byteLength };
}

const DATA_URL = /^data:([a-z]+\/[a-z0-9.+-]+);base64,(.*)$/s;

/** Splits a `data:` URL into media type and payload; null for any other URL. */
export function splitDataUrl(url: unknown): { mediaType: string; data: string } | null {
	if (typeof url !== "string") return null;
	const match = DATA_URL.exec(url);
	if (match === null) return null;
	const [, mediaType, data] = match;
	return mediaType === undefined || data === undefined ? null : { mediaType, data };
}
