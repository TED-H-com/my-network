import { beforeEach, expect, it, vi } from "vitest";
import { signedInApp, type TestClient } from "../../../../test/helpers/http.ts";
import { person } from "../../../../test/helpers/people.ts";
import { createTestRuntime, type TestRuntime } from "../../../../test/helpers/runtime.ts";
import { savePerson } from "../../domain/people.ts";
import { createLogger } from "../../log.ts";

let runtime: TestRuntime;
let client: TestClient;
let logs: string[];
let time: number;
beforeEach(async () => {
	logs = [];
	time = Date.parse("2026-12-27T01:00:00Z");
	runtime = await createTestRuntime(
		{ MYNETWORK_TIME_ZONE: "America/New_York" },
		{
			now: () => new Date(time),
			faces: null,
			log: createLogger("warn", (line) => logs.push(line)),
		},
	);
	client = await signedInApp(runtime);
	return async () => {
		vi.useRealTimers();
		await runtime.dispose();
	};
});

it("marks a contact today in the installation zone when POST has no body", async () => {
	const edit = person({ local: "王大明" }, { nextFollowupDate: "2027-01-03" });
	const { id } = await savePerson(runtime.ctx, null, { edit, baseUpdatedAt: null }, "owner");
	const response = await client.request(`/api/people/${id}/contacted`, { method: "POST" });
	expect(response.status).toBe(200);
	expect(response.headers.get("Cache-Control")).toBe("no-store");
	expect(await response.json()).toMatchObject({
		id,
		lastContactedDate: "2026-12-26",
		nextFollowupDate: "2027-01-03",
	});
});

it("returns a zero-byte vCard attachment when there are no contacts", async () => {
	const response = await client.request("/api/export/contacts.vcf");
	expect(response.status).toBe(200);
	expect(response.headers.get("Content-Type")).toBe("text/vcard; charset=utf-8");
	expect(response.headers.get("Content-Disposition")).toBe(
		'attachment; filename="my-network-20261226.vcf"',
	);
	expect(response.headers.get("Cache-Control")).toBe("no-store");
	expect(await response.body?.getReader().read()).toEqual({ done: true, value: undefined });
});

it("requires a multipart media type even when an import sends no headers or body", async () => {
	const response = await client.request("/api/import/preview", { method: "POST" });
	expect(response.status).toBe(415);
	expect(response.headers.get("Cache-Control")).toBe("no-store");
	expect(await response.json()).toEqual({
		error: { code: "unsupported_media", message: "Send the contact file as multipart/form-data" },
	});
});

it("normalizes a cleared AI base URL to null before returning and storing settings", async () => {
	const response = await client.request("/api/settings/ai", {
		method: "PUT",
		body: JSON.stringify({
			base: null,
			provider: "openai",
			model: "gpt-4o",
			baseUrl: "",
			apiKey: "",
		}),
	});
	expect(response.status).toBe(200);
	expect(response.headers.get("Cache-Control")).toBe("no-store");
	expect(await response.json()).toMatchObject({
		provider: "openai",
		baseUrl: null,
		hasApiKey: false,
	});
	expect(await (await client.request("/api/settings")).json()).toMatchObject({
		ai: { baseUrl: null },
	});
});

it("returns 499 with no models when the caller cancelled listing", async () => {
	const response = await client.request("/api/settings/ai/models", {
		method: "POST",
		signal: AbortSignal.abort(),
		body: JSON.stringify({
			provider: "openai-compatible",
			baseUrl: "http://127.0.0.1:1",
			apiKey: "",
		}),
	});
	expect(response.status).toBe(499);
	expect(response.headers.get("Cache-Control")).toBe("no-store");
	expect(response.body).toBeNull();
});

it("acknowledges a face installation request but warns if the provision rejects it", async () => {
	const response = await client.request("/api/settings/face-models/install", { method: "POST" });
	expect(response.status).toBe(202);
	expect(response.headers.get("Cache-Control")).toBe("no-store");
	expect(await response.json()).toMatchObject({ state: "missing", mode: "manual" });
	expect(logs.map((line) => JSON.parse(line))).toMatchObject([
		{
			level: "warn",
			message: "Face model installation failed",
			error: { message: "This installation was started without a face engine" },
		},
	]);
});

it("shares event authorization for under five seconds and drops queued delivery on abort", async () => {
	vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
	const cancel = new AbortController();
	const response = await client.request("/api/events", { signal: cancel.signal });
	expect(response.status).toBe(200);
	expect(response.headers.get("Content-Type")).toContain("text/event-stream");
	const reader = response.body?.getReader();
	if (!reader) throw new Error("No event stream");
	const publish = () => runtime.ctx.events.publish({ type: "review" });
	const frame = 'event: review\ndata: {"type":"review"}\n\n';
	try {
		publish();
		expect(new TextDecoder().decode((await reader.read()).value)).toBe(frame);
		expect((await client.request("/api/logout", { method: "POST" })).status).toBe(204);
		time += 4999;
		publish();
		expect(new TextDecoder().decode((await reader.read()).value)).toBe(frame);
		// A queued event must be discarded before even reading its contact data.
		let accessed = false;
		runtime.ctx.events.publish({
			type: "person",
			get personId() {
				accessed = true;
				return "contact";
			},
		});
		cancel.abort();
		expect((await reader.read()).done).toBe(true);
		expect(accessed).toBe(false);
		expect(vi.getTimerCount()).toBe(0);
	} finally {
		await reader.cancel();
	}
});

it("removes the heartbeat immediately for an already disconnected event reader", async () => {
	vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
	const response = await client.request("/api/events", { signal: AbortSignal.abort() });
	try {
		expect(response.status).toBe(200);
		expect(response.headers.get("X-Accel-Buffering")).toBe("no");
		expect(vi.getTimerCount()).toBe(0);
		expect(await response.body?.getReader().read()).toEqual({ done: true, value: undefined });
	} finally {
		if (!response.bodyUsed) await response.body?.cancel();
	}
});
