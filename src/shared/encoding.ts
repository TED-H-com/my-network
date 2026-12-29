const encoder = new TextEncoder();

/**
 * The UTF-8 size without encoding: line folding measures every character of a long line.
 * A lone surrogate counts as the 3-byte U+FFFD that TextEncoder writes in its place.
 */
export function utf8Length(text: string): number {
	let bytes = 0;
	for (let i = 0; i < text.length; i++) {
		const unit = text.charCodeAt(i);
		if (unit < 0x80) bytes += 1;
		else if (unit < 0x800) bytes += 2;
		else if (unit >= 0xd800 && unit < 0xdc00 && isLowSurrogate(text.charCodeAt(i + 1))) {
			bytes += 4;
			i++;
		} else bytes += 3;
	}
	return bytes;
}

function isLowSurrogate(unit: number) {
	return unit >= 0xdc00 && unit < 0xe000;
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
