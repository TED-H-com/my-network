import { createServer, request } from "node:http";
import { text } from "node:stream/consumers";
import { onTestFinished } from "vitest";

export type ResponseEdit = (body: Record<string, unknown>, url: URL, method: string) => void;

// Some omissions cannot be scripted with MockStep. Forward every request to the real
// loopback emulator so it still validates credentials, records calls and applies writes.
export async function editUpstreamResponse(origin: string, edit: ResponseEdit | "truncate") {
	const target = new URL(origin);
	if (target.hostname !== "127.0.0.1") throw new Error("Expected the local mock upstream");
	const server = createServer((input, output) => {
		const url = new URL(input.url ?? "/", target);
		if (url.origin !== target.origin) {
			output.writeHead(400).end();
			return;
		}
		const method = input.method ?? "GET";
		// The host and port come from the emulator's origin. Only the path is from the request.
		const forward = request(
			{
				host: target.hostname,
				port: target.port,
				path: `${url.pathname}${url.search}`,
				method,
				headers: { ...input.headers, host: target.host },
			},
			async (response) => {
				try {
					const body = JSON.parse(await text(response));
					if (edit !== "truncate") edit(body, url, method);
					const headers = { ...response.headers };
					delete headers["content-length"];
					output
						.writeHead(response.statusCode ?? 500, headers)
						.end(edit === "truncate" ? "{" : JSON.stringify(body));
				} catch (error) {
					output.destroy(error as Error);
				}
			},
		);
		forward.on("error", (error) => output.destroy(error));
		input.pipe(forward);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	onTestFinished(() => server[Symbol.asyncDispose]());
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("Missing loopback port");
	return `http://127.0.0.1:${address.port}`;
}
