import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { signedInApp, type TestClient } from "../../../../test/helpers/http.ts";
import { createTestRuntime, type TestRuntime } from "../../../../test/helpers/runtime.ts";
import { useMockUpstream as mockUpstream } from "../../../../tools/mock-upstream/testkit.ts";
import { releaseCheckSchema } from "../../../shared/api.ts";
import { createApiToken } from "../../auth/tokens.ts";
import * as version from "../../version.ts";

const mock = mockUpstream();
const path = "/api/settings/release-check";
const post = { method: "POST" };
let runtime: TestRuntime;
let client: TestClient;
beforeAll(async () => {
	runtime = await createTestRuntime({ MYNETWORK_TEST_RELEASES_ORIGIN: mock().url });
	client = await signedInApp(runtime);
});
afterAll(async () => runtime.dispose());

async function check(status = 200) {
	const response = await client.request(path, post);
	expect(response.status).toBe(status);
	expect(mock().control.requests).toHaveLength(1);
	return response.json();
}

it("keeps settings local and refuses anonymous callers and both token scopes", async () => {
	expect(await (await client.request("/api/settings")).json()).toMatchObject({
		version: version.appVersion(),
		timeZone: runtime.config.timeZone,
	});
	expect((await client.anonymous(path, post)).status).toBe(401);
	for (const scope of ["read", "write"] as const) {
		const { token } = await createApiToken(runtime.ctx.db, runtime.ctx.now().toISOString(), {
			scope,
			name: scope,
		});
		const headers = { Authorization: `Bearer ${token}` };
		expect((await client.anonymous(path, { ...post, headers })).status).toBe(403);
	}
	expect(mock().control.requests).toEqual([]);
});

it("makes one neutral GET to the fixed repository with no credentials, cookies or query", async () => {
	using fetchSpy = vi.spyOn(globalThis, "fetch");
	await check();
	expect(fetchSpy).toHaveBeenCalledWith(
		`${mock().url}/repos/TED-H-com/my-network/releases/latest`,
		expect.objectContaining({ credentials: "omit", redirect: "error" }),
	);
	const [request] = mock().control.requests;
	expect(request).toMatchObject({
		method: "GET",
		path: "/repos/TED-H-com/my-network/releases/latest",
		releaseHeaders: {
			accept: "application/vnd.github+json",
			version: "2022-11-28",
			agent: "release-check/1.0",
			hasQuery: false,
		},
	});
	const names = request?.releaseHeaders?.names ?? [];
	expect(names).not.toContain("cookie");
	expect(names).not.toContain("authorization");
	expect(
		names.filter(
			(name) =>
				![
					"host",
					"connection",
					"accept",
					"x-github-api-version",
					"user-agent",
					"accept-language",
					"sec-fetch-mode",
					"accept-encoding",
				].includes(name),
		),
	).toEqual([]);
});

it("uses the fixed production origin when no emulator is configured", async () => {
	const fetchLocal = globalThis.fetch;
	using spy = vi
		.spyOn(globalThis, "fetch")
		.mockImplementation((_, options) =>
			fetchLocal(`${mock().url}/repos/TED-H-com/my-network/releases/latest`, options),
		);
	runtime.config.releasesTestOrigin = null;
	try {
		await check();
		expect(spy.mock.calls[0]?.[0]).toBe(
			"https://api.github.com/repos/TED-H-com/my-network/releases/latest",
		);
	} finally {
		runtime.config.releasesTestOrigin = mock().url;
	}
});

it.each([
	["1.0.0-rc.1", "v1.0.0", "newer"],
	["1.0.0+build.1", "v1.0.0", "same"],
	["1.0.0", "v1.0.0-rc.1", "ahead"],
	["1.0.0", "v999999.999999.999999", "newer"],
])("compares %s against %s as %s and builds its own link", async (current, tag, result) => {
	using installed = vi.spyOn(version, "appVersion");
	installed.mockReturnValue(current);
	mock().control.releases = { tag };
	const body = await check();
	expect(releaseCheckSchema.parse(body)).toEqual(body);
	expect(body).toEqual({
		current,
		result,
		checkedAt: expect.any(String),
		latest: {
			tag,
			version: tag.slice(1),
			publishedAt: "2027-01-04T18:00:00Z",
			url: `https://github.com/TED-H-com/my-network/releases/tag/${tag}`,
		},
	});
});

it("returns unknown without any request for an invalid installed version", async () => {
	using installed = vi.spyOn(version, "appVersion");
	installed.mockReturnValue("dev");
	const response = await client.request(path, post);
	expect(response.status).toBe(200);
	expect(releaseCheckSchema.parse(await response.json())).toEqual({
		current: "dev",
		result: "unknown",
		checkedAt: expect.any(String),
	});
	expect(mock().control.requests).toEqual([]);
});

it("maps 404 to none without a latest release", async () => {
	mock().control.releases = { status: 404 };
	expect(await check()).toEqual({
		current: version.appVersion(),
		result: "none",
		checkedAt: expect.any(String),
	});
});

it.each([{ status: 429 }, { status: 403, remaining: 0 }])(
	"maps %j to rate_limited",
	async (reply) => {
		mock().control.releases = reply;
		expect(await check(429)).toMatchObject({ error: { code: "rate_limited" } });
	},
);

it("rejects invalid UTF-8 even in an ignored field", async () => {
	mock().control.releases = {
		raw: Buffer.concat([
			Buffer.from(
				'{"tag_name":"v1.0.0","published_at":"2027-01-05T00:00:00Z","draft":false,"prerelease":false,"extra":"',
			),
			Buffer.from([255]),
			Buffer.from('"}'),
		]),
	};
	expect(await check(502)).toMatchObject({ error: { code: "upstream_failed" } });
});

const limit = 1024 * 1024;
it("accepts a streamed body of exactly 1 MiB", async () => {
	mock().control.releases = { bytes: limit };
	expect(await check()).toHaveProperty("latest.tag", "v0.2.0");
});

it.each([
	{ status: 403 },
	{ status: 403, remaining: 1 },
	{ status: 500 },
	{ status: 500, remaining: 0 },
	{ status: 201 },
	{ status: 302 },
	{ drop: true },
	{ bytes: limit + 1 },
	{ bytes: 4 },
	{ draft: true },
	{ prerelease: true },
	{ tag: "12.3.4" },
	{ tag: "v1.0.0+build" },
	{ tag: "v1.0.0/notes" },
	{ tag: "v1.0.0-a..b" },
	{ tag: "v01.2.3" },
	{ tag: "v1000000.0.0" },
	{ tag: "v1.1000000.0" },
	{ tag: "v1.2.1000000" },
	{ date: null },
	{ date: "bad" },
	{ date: "2027-02-29T00:00:00Z" },
])("refuses %j without retries or response details", async (reply) => {
	mock().control.releases = reply;
	expect(await check(502)).toMatchObject({
		error: { code: "upstream_failed", message: "GitHub's answer could not be read." },
	});
});

it("limits the entire request including the streamed body to ten seconds", async () => {
	const timeout = AbortSignal.timeout.bind(AbortSignal);
	using timer = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => timeout(250));
	mock().control.releases = { delayMs: 2000 };
	expect(await check(504)).toMatchObject({ error: { code: "upstream_timeout" } });
	expect(timer).toHaveBeenCalledExactlyOnceWith(10_000);
});
