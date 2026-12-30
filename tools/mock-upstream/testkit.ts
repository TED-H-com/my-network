import sharp from "sharp";
import { afterAll, beforeAll, beforeEach } from "vitest";
import { renderTestCard } from "../../test/helpers/images.ts";
import { type MockControl, type MockUpstream, startMockUpstream } from "./server.ts";

/** Fixtures and small helpers for tests that talk to the mock upstream. Not used at run time. */

/**
 * Gives a test file one mock upstream: started before its first test, reset before each test and
 * closed after the last. Call it at the top level of the file or of a `describe` block; the
 * function it returns hands out the running mock inside tests and hooks.
 */
export function useMockUpstream(): () => MockUpstream {
	let mock: MockUpstream | undefined;
	beforeAll(async () => {
		mock = await startMockUpstream();
	});
	beforeEach(() => {
		mock?.control.reset();
	});
	afterAll(async () => {
		await mock?.close();
		mock = undefined;
	});
	return () => {
		if (mock === undefined) throw new Error("The mock upstream is not running at this point.");
		return mock;
	};
}

/** One fictional Messaging API channel, isolated by useMockUpstream's per-test reset. */
export function lineChannel(
	mock: MockUpstream,
	channelId = "1234567890",
	channelSecret = "test-channel-secret",
) {
	const line = mock.control.line;
	line.state.channels.set(channelId, channelSecret);
	return { line, channelId, channelSecret };
}

export type TestImageMime = "image/jpeg" | "image/png" | "image/webp";

export interface TestImage {
	mime: TestImageMime;
	bytes: Uint8Array;
}

/** A real, decodable image in the given format; `label` is drawn on it and changes its bytes. */
export async function testImage(mime: TestImageMime, label = "CARD"): Promise<TestImage> {
	const size = { width: 480, height: 300, lines: [label] };
	if (mime === "image/jpeg") {
		return { mime, bytes: new Uint8Array(await renderTestCard({ ...size, format: "jpeg" })) };
	}
	const png = await renderTestCard({ ...size, format: "png" });
	if (mime === "image/png") return { mime, bytes: new Uint8Array(png) };
	return { mime, bytes: new Uint8Array(await sharp(png).webp().toBuffer()) };
}

/** A schema with every construct the product's schemas use, as `z.toJSONSchema` would emit it. */
export const SAMPLE_SCHEMA: Record<string, unknown> = {
	$schema: "https://json-schema.org/draft/2020-12/schema",
	type: "object",
	properties: {
		title: { type: "string", description: "Free text." },
		tags: { type: "array", items: { type: "string" } },
		kind: { type: "string", enum: ["plain", "folded"] },
		checked: { type: "boolean" },
		detail: {
			type: "object",
			properties: { note: { type: "string" } },
			required: ["note"],
			additionalProperties: false,
		},
	},
	required: ["title", "tags", "kind", "checked", "detail"],
	additionalProperties: false,
};

/** A value that conforms to `SAMPLE_SCHEMA` and is not its smallest one. */
export const SAMPLE_VALUE = {
	title: "sample",
	tags: ["one", "two"],
	kind: "folded",
	checked: true,
	detail: { note: "kept" },
};

/** The smallest value that conforms to `SAMPLE_SCHEMA`: what the mock answers by default. */
export const SAMPLE_MINIMAL = {
	title: "",
	tags: [],
	kind: "plain",
	checked: false,
	detail: { note: "" },
};

/** The value a promise rejects with. Fails the test when the promise resolves instead. */
export async function rejection(promise: Promise<unknown>): Promise<unknown> {
	let resolved: unknown;
	try {
		resolved = await promise;
	} catch (error) {
		return error;
	}
	throw new Error(
		`Expected a rejection, but the promise resolved with ${JSON.stringify(resolved)}`,
	);
}

/** Walks into parsed JSON by keys and indexes; `undefined` as soon as the path leaves the data. */
export function dig(value: unknown, ...path: (string | number)[]): unknown {
	let current = value;
	for (const step of path) {
		if (typeof current !== "object" || current === null) return undefined;
		current = (current as Record<string | number, unknown>)[step];
	}
	return current;
}

/** Waits until `condition` holds, polling; fails the test when it does not within `timeoutMs`. */
export async function waitFor(condition: () => boolean, timeoutMs = 15_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!condition()) {
		if (Date.now() > deadline) throw new Error("The awaited condition did not come true in time.");
		await new Promise((resolve) => setTimeout(resolve, 2));
	}
}

/** Wait until the named request is on record and blocked on control.release(name). */
export async function held(control: MockControl, name: string): Promise<void> {
	await waitFor(() => control.requests.some((request) => request.hold === name));
}
