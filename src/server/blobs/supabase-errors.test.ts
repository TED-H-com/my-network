import { once } from "node:events";
import { createServer, ServerResponse } from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AppError } from "../../shared/errors.ts";
import { createLogger } from "../log.ts";
import { sha256Hex } from "./store.ts";
import { createStorageClient, SupabaseBlobStore } from "./supabase.ts";

const serviceKey = "private-storage-test-key";
const bytes = Buffer.from("名片");
const key = sha256Hex(bytes);
const path = `${key.slice(0, 2)}/${key.slice(2, 4)}/${key}`;
const object = `/storage/v1/object/cards/${path}`;
const bucket = "/storage/v1/bucket/cards";

type Answer = (response: ServerResponse) => void;

function json(status: number, body: object): Answer {
	return (response) => {
		response.writeHead(status, { "Content-Type": "application/json" });
		response.end(JSON.stringify(body));
	};
}

const ready = json(200, { name: "cards", id: "cards", public: false });
const missing = json(400, { statusCode: "404", code: "NoSuchBucket", message: "Bucket not found" });

let url: string;
let store: SupabaseBlobStore;
const answers: Answer[] = [];
const requests: string[] = [];
const server = createServer((request, response) => {
	requests.push(`${request.method} ${request.url}`);
	request.resume();
	const answer = answers.shift();
	if (answer) answer(response);
	else response.writeHead(500).end();
});

beforeEach(async () => {
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	expect.assert(address && typeof address !== "string");
	url = `http://127.0.0.1:${address.port}`;
	store = new SupabaseBlobStore({ url, serviceKey, bucket: "cards" });
});

afterEach(async () => {
	server.closeAllConnections();
	await new Promise<void>((resolve) => server.close(() => resolve()));
	answers.length = 0;
	requests.length = 0;
});

async function privateFailure(request: Promise<unknown>): Promise<AppError> {
	const failure = await request.catch((error: unknown) => error);
	expect.assert(failure instanceof AppError);
	// The logger walks each cause and includes stacks as well as messages.
	let line = "";
	createLogger("error", (text) => {
		line += text;
	}).error("storage", { error: failure });
	expect(line).toContain(failure.message);
	expect(line).not.toContain(serviceKey);
	return failure;
}

describe("Storage status and error codes", () => {
	it.each([
		{ statusCode: "400", code: "NoSuchKey" },
		{ statusCode: "404", code: "not_found" },
	])("reports a missing picture for $statusCode / $code", async (error) => {
		answers.push(ready, json(400, { ...error, message: "Object not found" }));
		await expect(store.get(key)).rejects.toMatchObject({
			code: "not_found",
			message: `Blob ${key} is not in the store`,
		});
		expect(requests).toEqual([`GET ${bucket}`, `GET ${object}`]);
	});

	it.each([
		{ statusCode: "400", code: "KeyAlreadyExists" },
		{ statusCode: "409", code: "Duplicate" },
	])("accepts a duplicate upload for $statusCode / $code without retrying", async (error) => {
		answers.push(ready, json(400, { ...error, message: "The resource already exists" }));
		await store.put(key, bytes, "image/png");
		expect(requests).toEqual([`GET ${bucket}`, `POST ${object}`]);
	});

	it("rechecks privacy after BucketAlreadyExists even without a 409", async () => {
		answers.push(
			missing,
			json(400, {
				statusCode: "400",
				code: "BucketAlreadyExists",
				message: "Bucket already exists",
			}),
			json(200, { name: "cards", id: "cards", public: true }),
		);
		await expect(store.put(key, bytes, "image/png")).rejects.toMatchObject({
			code: "not_configured",
		});
		expect(requests).toEqual([`GET ${bucket}`, "POST /storage/v1/bucket", `GET ${bucket}`]);
	});

	it.each([
		{ doing: "creating the bucket", route: "POST /storage/v1/bucket", call: () => store.get(key) },
		{
			doing: "storing a picture",
			route: `POST ${object}`,
			call: () => store.put(key, bytes, "image/png"),
		},
		{
			doing: "removing a picture",
			route: "DELETE /storage/v1/object/cards",
			call: () => store.delete(key),
		},
		{
			doing: "listing the pictures",
			route: "POST /storage/v1/object/list-v2/cards",
			call: () => store.list()[Symbol.asyncIterator]().next(),
		},
	])(
		"uses HTTP status for an invalid statusCode and redacts the refusal when $doing",
		async ({ doing, route, call }) => {
			answers.push(
				doing === "creating the bucket" ? missing : ready,
				json(403, {
					statusCode: "AccessDenied",
					code: "AccessDenied",
					message: `denied ${serviceKey}`,
				}),
			);
			const failure = await privateFailure(call());
			expect(failure).toMatchObject({
				code: "upstream_failed",
				details: { status: 403, reason: "auth" },
				message: `Supabase Storage answered 403 (${doing}): denied [service key]`,
				cause: {
					message: "denied [service key]",
					stack: expect.stringContaining("denied [service key]"),
				},
			});
			expect(requests).toEqual([`GET ${bucket}`, route]);
		},
	);
});

it("stops the in-flight Storage request when the caller aborts before the time limit", async () => {
	const caller = new AbortController();
	const reason = new Error("Backup cancelled");
	// The SDK accepts a signal on download. Hold the response until the caller cancels.
	let signal: AbortSignal | null | undefined;
	const storage = createStorageClient(
		{ url, serviceKey },
		{
			fetch(input, init) {
				signal = init?.signal;
				return fetch(input, init);
			},
		},
	);
	const received = once(server, "request");
	answers.push(() => {});
	const download = Promise.resolve(
		storage.from("cards").download(path, {}, { signal: caller.signal }),
	);
	const [, response] = await received;
	expect.assert(response instanceof ServerResponse);
	const closed = once(response, "close");
	caller.abort(reason);
	expect(signal?.reason).toBe(reason);
	const { error } = await download;
	expect.assert(error && "originalError" in error);
	expect(error.originalError).toBe(reason);
	await closed;
	expect(response.writableEnded).toBe(false);
	expect(requests).toEqual([`GET ${object}`]);
});

// Abort after headers so the real download fails while Storage is reading the body.
function interrupted(reason: unknown): Promise<Buffer> {
	answers.push(ready, (response) => {
		response.write("partial picture");
	});
	const download = new SupabaseBlobStore(
		{ url, serviceKey, bucket: "cards" },
		{
			fetch: async (input, init) => {
				if (String(input) !== url + object) return fetch(input, init);
				const response = await fetch(input, init);
				const reader = response.body?.getReader();
				// The body breaks off after the first chunk with this reason. Node 22 reports an abort
				// during the body as a plain AbortError, so the reason comes from the stream itself.
				const body = new ReadableStream<Uint8Array>({
					async pull(controller) {
						const chunk = await reader?.read();
						if (chunk?.value) controller.enqueue(chunk.value);
						controller.error(reason);
						await reader?.cancel();
					},
				});
				return new Response(body, { status: response.status, headers: response.headers });
			},
		},
	);
	return download.get(key);
}

describe("an interrupted Storage download", () => {
	it("preserves the caller's AppError when the body stops", async () => {
		const reason = new AppError("busy", "Backup stopped");
		await expect(interrupted(reason)).rejects.toBe(reason);
	});

	it("preserves the AppError code but removes the key from its message and cause", async () => {
		const reason = new AppError("busy", `Stopped ${serviceKey}`, { cause: `Bearer ${serviceKey}` });
		const failure = await privateFailure(interrupted(reason));
		expect(failure).toMatchObject({
			code: "busy",
			message: "Stopped [service key]",
			cause: "Bearer [service key]",
		});
	});

	it("keeps the key out of the logged error name even without a stack", async () => {
		const proxy = new Error("refused");
		proxy.name = `Proxy ${serviceKey}`;
		delete proxy.stack;
		const failure = await privateFailure(interrupted(proxy));
		expect(failure.cause).toMatchObject({ name: "Proxy [service key]", message: "refused" });
	});

	it("maps a string failure to upstream_failed and redacts every key in the cause", async () => {
		const failure = await privateFailure(interrupted(`apikey=${serviceKey}, Bearer ${serviceKey}`));
		expect(failure).toMatchObject({
			code: "upstream_failed",
			message: "Supabase Storage cannot be reached (reading a picture)",
			cause: "apikey=[service key], Bearer [service key]",
		});
	});

	it("keeps a stackless cause intact when it does not mention the key", async () => {
		const reason = new Error("interrupted");
		delete reason.stack;
		const failure = await privateFailure(interrupted(reason));
		expect(failure.code).toBe("upstream_failed");
		expect(failure.cause).toBe(reason);
	});

	it("finds a string cause under a stackless timeout and keeps the chain sanitized", async () => {
		const timeout = new Error("proxy timeout", { cause: `Bearer ${serviceKey}` });
		timeout.name = "TimeoutError";
		delete timeout.stack;
		const failure = await privateFailure(interrupted(new Error("read failed", { cause: timeout })));
		expect(failure).toMatchObject({
			code: "upstream_timeout",
			message: "Supabase Storage did not answer in time (reading a picture)",
			cause: {
				message: "read failed",
				cause: { name: "TimeoutError", message: "proxy timeout", cause: "Bearer [service key]" },
			},
		});
	});

	it("scrubs a key that appears only in a nested stack", async () => {
		const proxy = new Error("refused");
		proxy.stack = `proxy header: ${serviceKey}`;
		const failure = await privateFailure(interrupted(new Error("read failed", { cause: proxy })));
		expect(failure.cause).toMatchObject({
			message: "read failed",
			cause: { stack: "proxy header: [service key]" },
		});
	});

	it("withholds the seventh error even when it alone contains the key", async () => {
		let reason = new Error(`Bearer ${serviceKey}`);
		for (let i = 5; i >= 0; i--) reason = new Error(`proxy ${i}`, { cause: reason });
		let cause = (await privateFailure(interrupted(reason))).cause;
		for (let i = 0; i <= 5; i++) {
			expect.assert(cause instanceof Error);
			expect(cause.message).toBe(`proxy ${i}`);
			cause = cause.cause;
		}
		expect.assert(cause instanceof Error);
		expect(cause.message).toBe("Failure withheld: cause chain too deep");
		expect(cause.cause).toBeUndefined();
	});
});
