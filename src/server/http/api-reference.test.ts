import { readFileSync } from "node:fs";
import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TEST_ORIGIN } from "../../../test/helpers/http.ts";
import { createTestRuntime, type TestRuntime } from "../../../test/helpers/runtime.ts";
import { createApiToken } from "../auth/tokens.ts";
import type { AppContext } from "../context.ts";
import { createCalendarFeed } from "../domain/exports.ts";
import { createApp } from "./app.ts";
import { type AppEnv, buildProxyList, isPublicRoute, ownerOnly, requireAuth } from "./auth.ts";
import { errorResponse } from "./errors.ts";

type Access = "public" | "owner" | "read" | "write";

function parseReference(file: string, header: string) {
	const lines = readFileSync(new URL(`../../../docs/${file}`, import.meta.url), "utf8").split(
		/\r?\n/,
	);
	const routes = new Map<string, string>();
	let inTable = false;
	for (const [index, line] of lines.entries()) {
		const location = `${file}:${index + 1}`;
		if (line === header) {
			if (lines[index + 1] !== "|---|---|---|---|") {
				throw new Error(`${location} expected four-column separator after header`);
			}
			inTable = true;
			continue;
		}
		if (line === "|---|---|---|---|" && lines[index - 1] === header) continue;
		if (line === "") {
			inTable = false;
			continue;
		}
		if (!inTable && !line.includes("|")) continue;
		const match =
			/^\| ([A-Z]+) \| `(\/api\/[^\s`|]+|\/line(?:\/\w+)?)` \| (public|owner|read|write) \| ([^|]+) \|$/.exec(
				line,
			);
		if (!inTable || !match?.[4]?.trim()) {
			throw new Error(`${location} malformed route row, expected ${header}, got ${line}`);
		}
		const key = `${match[1]} ${match[2]}`;
		if (routes.has(key)) throw new Error(`${location} duplicate route ${key}`);
		routes.set(key, match[3] ?? "");
	}
	return routes;
}

async function registeredAccess(app: Hono<AppEnv>, ctx: AppContext, reader: string, feed: string) {
	// SAFE_METHODS and READ_ONLY_POSTS are private. Run requireAuth alone with a real read
	// token so changes to either rule apply here without executing any endpoint.
	const guard = new Hono<AppEnv>();
	guard.onError((error, c) => errorResponse(error, c, ctx.log));
	guard.use("*", requireAuth(ctx, buildProxyList(ctx.config.trustedProxies)));
	guard.all("*", (c) => c.body(null, 204));

	const routes = new Map<string, Access>();
	for (const { method, path, handler } of app.routes) {
		// ALL /* supplies security headers and the static/SPA client. ALL /api/* supplies
		// body limits, authentication and the API 404 fallback. None is an endpoint.
		if (method === "ALL" && (path === "/*" || path === "/api/*")) continue;
		// Hono registers each middleware separately, including ownerOnly on /api/passphrase,
		// /api/sessions/*, /api/tokens/* and individual verbs. Count each endpoint once.
		const key = `${method} ${path}`;
		if (handler === ownerOnly || routes.has(key)) continue;
		const concrete = path === "/api/calendar/:file" ? feed : path.replace(/:\w+/g, "1");
		const [chain] = app.router.match(method, concrete);
		expect(
			chain.some(([[, route]]) => route.path === path && route.method === method),
			key,
		).toBe(true);
		if (isPublicRoute(method, concrete)) {
			routes.set(key, "public");
		} else if (chain.some(([[fn]]) => fn === ownerOnly)) {
			routes.set(key, "owner");
		} else {
			const response = await guard.request(concrete, {
				method,
				headers: { Authorization: reader },
			});
			if (response.status === 204) {
				routes.set(key, "read");
			} else {
				expect(response.status, key).toBe(403);
				expect(await response.json(), key).toMatchObject({
					error: { details: { reason: "read_only_token" } },
				});
				routes.set(key, "write");
			}
		}
	}
	return routes;
}

describe("HTTP API reference", () => {
	let runtime: TestRuntime;
	let app: Hono<AppEnv>;
	let registered: Map<string, Access>;
	let reader: string;
	let writer: string;
	let feed: string;

	beforeAll(async () => {
		runtime = await createTestRuntime();
		const { ctx } = runtime;
		app = createApp(ctx);
		const bearer = async (scope: "read" | "write") => {
			const { token } = await createApiToken(ctx.db, ctx.now().toISOString(), {
				name: scope,
				scope,
			});
			return `Bearer ${token}`;
		};
		reader = await bearer("read");
		writer = await bearer("write");
		feed = new URL(await createCalendarFeed(ctx, TEST_ORIGIN)).pathname;
		registered = await registeredAccess(app, ctx, reader, feed);
	});

	afterAll(async () => {
		await runtime?.dispose();
	});

	it("matches both route tables to the registered methods, paths and access rules", () => {
		const en = parseReference("api.md", "| Method | Path | Access | What it does |");
		const zh = parseReference("api.zh-TW.md", "| 方法 | 路徑 | 權限 | 用途 |");
		expect(en, "docs/api.md").toEqual(registered);
		expect(zh, "docs/api.zh-TW.md").toEqual(registered);
		expect([...zh]).toEqual([...en]);
	});

	it.each([
		["GET", "/api/calendar/:file", "public", 200],
		["GET", "/api/tokens", "owner", 200],
		["GET", "/api/settings/calendar-feed", "owner", 200],
		["GET", "/api/people", "read", 200],
		["POST", "/api/export/contacts.json", "read", 200],
		["POST", "/api/tags", "write", 201],
	] as const)("checks %s %s (%s) against real requests", async (method, path, access, success) => {
		expect(registered.get(`${method} ${path}`)).toBe(access);
		for (const [caller, authorization] of [
			["anonymous", ""],
			["read", reader],
			["write", writer],
		] as const) {
			const headers = new Headers();
			if (authorization) headers.set("Authorization", authorization);
			const init: RequestInit = { method, headers };
			if (method === "POST") {
				headers.set("Content-Type", "application/json");
				init.body = JSON.stringify(
					path === "/api/tags" ? { name: "Optics", category: "industry" } : {},
				);
			}
			const response = await app.request(path === "/api/calendar/:file" ? feed : path, init);
			if (caller === "anonymous" && access !== "public") {
				expect(response.status, caller).toBe(401);
				expect(await response.json()).toMatchObject({
					error: { code: "unauthorized", details: { reason: "login_required" } },
				});
			} else if (access === "owner" || (access === "write" && caller === "read")) {
				expect(response.status, caller).toBe(403);
				const reason = access === "owner" ? "session_required" : "read_only_token";
				expect(await response.json()).toMatchObject({
					error: { code: "forbidden", details: { reason } },
				});
			} else {
				expect(response.status, caller).toBe(success);
				await response.body?.cancel();
			}
		}
	});
});
