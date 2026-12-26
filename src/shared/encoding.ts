const encoder = new TextEncoder();

export function utf8Length(text: string): number {
	// Line folding often measures individual ASCII characters.
	if (text.length === 1 && text.charCodeAt(0) < 128) return 1;
	return encoder.encode(text).length;
}

export function bytesToBase64(bytes: Uint8Array): string {
	const chunks: string[] = [];
	// Bound the argument count and align chunks to base64 triples so only the last can pad.
	const step = 3 * 8192;
	for (let start = 0; start < bytes.length; start += step) {
		chunks.push(btoa(String.fromCharCode(...bytes.subarray(start, start + step))));
	}
	return chunks.join("");
}

export function textToBase64Url(text: string): string {
	return bytesToBase64(encoder.encode(text))
		.replaceAll("+", "-")
		.replaceAll("/", "_")
		.replace(/=+$/, "");
}
