// Limit the decoded stream, even with compression or no Content-Length.
export async function boundedBody(response: Response, limit: number, tooLarge: () => never) {
	const reader = response.body?.getReader();
	if (!reader) return Buffer.alloc(0);
	const chunks: Uint8Array[] = [];
	let used = 0;
	for (;;) {
		const { value, done } = await reader.read();
		if (done) return Buffer.concat(chunks, used);
		if (used + value.length > limit) {
			await reader.cancel().catch(() => {});
			return tooLarge();
		}
		chunks.push(value);
		used += value.length;
	}
}
