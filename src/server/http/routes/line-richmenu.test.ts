import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import SqliteDatabase from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cliEnv, cliStorage } from "../../../../test/helpers/cli.ts";
import { signedInApp, type TestClient } from "../../../../test/helpers/http.ts";
import {
	createTestRuntime,
	TEST_DIALECT,
	type TestRuntime,
} from "../../../../test/helpers/runtime.ts";
import {
	held,
	lineChannel,
	useMockUpstream as mockUpstream,
} from "../../../../tools/mock-upstream/testkit.ts";
import {
	richMenuCheckSchema,
	richMenuCreateSchema,
	richMenuRemoveSchema,
} from "../../../shared/line.ts";
import { writeAuthSecret } from "../../auth/secrets-store.ts";
import { createApiToken } from "../../auth/tokens.ts";
import { writeTransaction } from "../../db/util.ts";
import { restoreInstallationBackup, writeInstallationBackup } from "../../domain/backup.ts";
import { saveLineSettings } from "../../domain/line.ts";
import { readSetting, type StoredLine, writeSetting } from "../../domain/settings.ts";
import { encryptSecret } from "../../secrets.ts";

const mock = mockUpstream();
const path = "/api/settings/line/rich-menu";
const owner = `U${"1".repeat(32)}`,
	other = `U${"2".repeat(32)}`;
const foreign = `richmenu-${"b".repeat(32)}`;
const base = "https://cards.example.org";
const userPath = `/v2/bot/user/${owner}/richmenu`;
const menuPath = "/v2/bot/richmenu";
const at = "2026-12-01T12:34:56.000Z";
const liff = { enabled: true, loginChannelId: "123", liffId: "123-Test1234" };
const empty = {
	unfinishedMenuId: null,
	richMenuId: null,
	richMenuTarget: null,
	richMenuCreatedAt: null,
	richMenuLanguage: null,
};
let runtime: TestRuntime, client: TestClient;
const state = () => mock().control.line.state;
const stored = () => readSetting(runtime.ctx.db, "line");
async function edit(patch: Partial<StoredLine>) {
	const next = { ...(await stored()), ...patch };
	await writeSetting(runtime.ctx.db, at, "line", next);
	return next;
}
beforeEach(async () => {
	const { channelId, channelSecret } = lineChannel(mock());
	state().users.set(owner, {});
	state().users.set(other, {});
	runtime = await createTestRuntime(
		{ MYNETWORK_TEST_LINE_ORIGIN: mock().url, MYNETWORK_PUBLIC_URL: base },
		{ now: () => new Date(at) },
	);
	client = await signedInApp(runtime);
	await saveLineSettings(runtime.ctx, {
		enabled: true,
		channelId,
		channelSecret,
		liff,
		webhook: { enabled: true },
		base: null,
	});
	await edit({ webhook: { enabled: true, userId: owner }, liff: { ...liff, userId: other } });
});
afterEach(async () => {
	vi.restoreAllMocks();
	await runtime.dispose();
});

const create = (body: unknown = {}) =>
	client.request(path, { method: "POST", body: JSON.stringify(body) });
const remove = () => client.request(path, { method: "DELETE" });
const check = () => client.request(`${path}/check`, { method: "POST" });
const calls = () => mock().control.requests.map((r) => `${r.method} ${r.path}`);
async function json(response: Response, status = 200) {
	const text = await response.text();
	for (const hidden of [owner, other, '"userId":', "test-channel-secret", "channelSecretEncrypted"])
		expect(text).not.toContain(hidden);
	expect(response.status, text).toBe(status);
	return JSON.parse(text);
}
async function reason(pending: Promise<Response>, expected: string) {
	expect((await json(await pending, 409)).error.details.reason).toBe(expected);
}

it("sends exact browser and LIFF menus in both installation languages to the linked owner alone", async () => {
	const initial = await stored();
	const s = state();
	s.defaultMenu = foreign;
	s.userMenus.set(other, foreign);
	for (const language of ["zh-TW", "en"] as const) {
		await writeSetting(runtime.ctx.db, at, "preferences", {
			language,
			defaultRegion: "TW",
			showLocalNumbers: false,
		});
		for (const target of ["browser", "liff"]) {
			const start = calls().length;
			const { richMenuId: old } = await stored();
			const result = await json(await create(target === "browser" ? {} : { target }));
			expect(richMenuCreateSchema.parse(result)).toEqual(result);
			const id = result.richMenuId;
			const fields = {
				richMenuId: id,
				richMenuTarget: target,
				richMenuLanguage: language,
				richMenuCreatedAt: at,
			};
			expect(result).toEqual({ ...fields, unfinishedMenuId: null, cleanupFailedId: null });
			expect(await stored()).toEqual({ ...initial, ...fields });
			expect((await json(await client.request("/api/settings"))).line).toMatchObject(fields);
			const urls = ["/capture", "/cards", "/people"].map((p) =>
				target === "browser"
					? `${base}${p}?openExternalBrowser=1`
					: `https://liff.line.me/123-Test1234${p}`,
			);
			expect(s.menus.get(id)).toEqual({
				richMenuId: id,
				name: "My Network 2026-12-01",
				selected: true,
				chatBarText: language === "en" ? "My Network" : "我的人脈",
				size: { width: 2500, height: 843 },
				areas: [
					[0, 833],
					[833, 834],
					[1667, 833],
				].map(([x, width], i) => ({
					bounds: { x, y: 0, width, height: 843 },
					action: { type: "uri", uri: urls[i] },
				})),
			});
			const bytes = await readFile(`src/server/line/richmenu/${language}.png`);
			expect(s.images.get(id)?.bytes.equals(bytes)).toBe(true);
			expect(s.userMenus).toEqual(
				new Map([
					[owner, id],
					[other, foreign],
				]),
			);
			expect(s.defaultMenu).toBe(foreign);
			expect(s.menus.size).toBe(1);
			expect(calls().slice(start)).toEqual([
				...(old ? [] : ["POST /oauth2/v3/token"]),
				`POST ${menuPath}/validate`,
				`POST ${menuPath}`,
				`POST ${menuPath}/${id}/content`,
				`GET ${userPath}`,
				`POST ${userPath}/${id}`,
				...(old ? [`DELETE ${menuPath}/${old}`] : []),
			]);
		}
	}
});
it("uses the data host only for the PNG upload", async () => {
	const send = globalThis.fetch;
	const hosts: string[] = [];
	using _redirect = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
		const url = new URL(String(input));
		hosts.push(url.host);
		return send(mock().url + url.pathname, init);
	});
	runtime.config.lineTestOrigin = null;
	await json(await create());
	const api = "api.line.me";
	expect(hosts).toEqual([api, api, api, "api-data.line.me", api, api]);
});
it("refuses anonymous callers and both token scopes on all three operations", async () => {
	for (const scope of ["write", "read"] as const) {
		const { token } = await createApiToken(runtime.ctx.db, at, { name: scope, scope });
		for (const [route, method] of [
			[path, "POST"],
			[path, "DELETE"],
			[`${path}/check`, "POST"],
		] as const) {
			expect((await client.anonymous(route, { method })).status).toBe(401);
			expect(
				(await client.anonymous(route, { method, headers: { Authorization: `Bearer ${token}` } }))
					.status,
			).toBe(403);
		}
	}
	expect(calls()).toEqual([]);
});
it("requires a valid linked owner, enabled messaging and credentials without contacting LINE", async () => {
	const before = await stored();
	for (const [patch, why] of [
		[{ enabled: false }, "line_disabled"],
		[{ channelId: "" }, "line_credentials"],
		[{ channelSecretEncrypted: null }, "line_credentials"],
		[{ webhook: { enabled: true, userId: null } }, "line_owner"],
		[{ webhook: { enabled: true, userId: "all" } }, "line_owner"],
		[{ webhook: { enabled: true, userId: `${owner}a` } }, "line_owner"],
		[{ webhook: { enabled: true, userId: owner.slice(0, -1) } }, "line_owner"],
	] as const) {
		await edit({ ...before, ...patch });
		for (const request of [create, check, remove]) await reason(request(), why);
	}
	await edit({ ...before, richMenuId: "../../user/all/richmenu" });
	await json(await remove(), 502);
	expect(calls()).toEqual([]);
});
it("refuses invalid inputs, incomplete LIFF and unsafe or missing HTTPS bases before validation", async () => {
	for (const input of [
		{ target: "app" },
		{ replace: "true" },
		{ base: null },
		{ userId: other },
		null,
	])
		await json(await create(input), 400);
	const before = await stored();
	for (const patch of [{ enabled: false }, { loginChannelId: "" }, { liffId: "" }]) {
		await edit({ liff: { ...before.liff, ...patch } });
		await reason(create({ target: "liff" }), "line_menu_liff");
	}
	await edit(before);
	for (const url of [
		null,
		"http://cards.example.org",
		`${base}?a`,
		`${base}#a`,
		"https://user@example.org",
	]) {
		runtime.config.publicUrl = url;
		for (const target of ["browser", "liff"])
			await reason(create({ target }), url ? "https_required" : "public_url_unset");
	}
	expect(calls()).toEqual([]);
	runtime.config.publicUrl = base;
	await edit({ liff: { enabled: false, loginChannelId: "", liffId: "", userId: null } });
	expect((await json(await create())).richMenuTarget).toBe("browser");
});
it("asks before displacing another tool's menu and never deletes it", async () => {
	const { richMenuId: id } = await json(await create());
	const s = state();
	s.defaultMenu = id;
	const original = await edit(empty);
	await reason(create(), "line_menu_replace");
	expect(await stored()).toEqual(original);
	expect([...s.menus.keys()]).toEqual([id]);
	expect(s.userMenus.get(owner)).toBe(id);
	const result = await json(await create({ replace: true }));
	expect(s.userMenus.get(owner)).toBe(result.richMenuId);
	expect(s.defaultMenu).toBe(id);
	expect(s.menus.has(id)).toBe(true);
	expect(calls()).not.toContain(`DELETE ${menuPath}/${id}`);
});
it("serializes creation and removal, keeps unrelated edits and releases the guard", async () => {
	const { control } = mock();
	control.enqueue({}, { hold: "validate" });
	const pending = create();
	await held(control, "validate");
	try {
		await reason(create(), "line_menu_busy");
		await reason(remove(), "line_menu_busy");
		await reason(check(), "line_menu_busy");
		expect(calls()).toHaveLength(2);
		await edit({ webhook: { enabled: false, userId: owner } });
	} finally {
		control.release("validate");
	}
	await json(await pending);
	expect((await stored()).webhook.enabled).toBe(false);
	control.enqueue({ hold: "removing" });
	const deleting = remove();
	await held(control, "removing");
	try {
		await reason(create(), "line_menu_busy");
	} finally {
		control.release("removing");
	}
	await json(await deleting);
	expect(state().menus.size).toBe(0);
});
it("rolls back only the new menu when the channel, secret, linked user or stored ID changes during link", async () => {
	const { control } = mock();
	const original = await stored();
	for (const patch of [
		{ channelId: "333" },
		{ channelSecretEncrypted: encryptSecret(runtime.ctx.masterKey, "changed") },
		{ webhook: { enabled: true, userId: other } },
		{ richMenuId: foreign },
	]) {
		await edit(original);
		const hold = randomUUID();
		control.enqueue(...(calls().length ? [] : [{}]), {}, {}, {}, {}, { hold });
		const pending = create();
		await held(control, hold);
		const next = await edit(patch);
		next.unfinishedMenuId = null;
		control.release(hold);
		await reason(pending, "line_changed");
		expect(await stored()).toEqual(next);
		expect(state().menus.size).toBe(0);
		expect(state().userMenus.size).toBe(0);
		expect(calls()).not.toContain(`DELETE ${menuPath}/${foreign}`);
	}
});
it("preserves the original menu and state on validation, creation, upload, lookup, link and timeout failures", async () => {
	const { richMenuId: id } = await json(await create());
	const original = await stored();
	const { control } = mock();
	for (const [index, status] of [
		[0, 400],
		[1, 400],
		[2, 400],
		[3, 500],
		[4, 404],
		[2, 0],
	] as const) {
		const start = calls().length;
		control.enqueue(
			...Array.from({ length: index }, () => ({})),
			status ? { status } : { delayMs: 1000 },
		);
		const timeout = AbortSignal.timeout.bind(AbortSignal);
		let count = 0;
		using _deadline = vi
			.spyOn(AbortSignal, "timeout")
			.mockImplementation((ms) => timeout(!status && count++ === index ? 30 : ms));
		const response = await json(await create(), status ? 502 : 504);
		if (status) expect(response.error.details.status).toBe(status);
		else expect(response.error.code).toBe("upstream_timeout");
		expect(calls().slice(start)).toHaveLength(index + 1 + (index >= 2 ? 2 : 0));
		expect(await stored()).toEqual(original);
		expect([...state().menus.keys()]).toEqual([id]);
		expect(state().userMenus.get(owner)).toBe(id);
	}
});
it("refreshes a rejected upload token once and reports failed cleanup only after linking and storing", async () => {
	const { control } = mock();
	control.enqueue({}, {}, {}, { status: 401 });
	const { richMenuId: old } = await json(await create());
	expect(calls().filter((c) => c === "POST /oauth2/v3/token")).toHaveLength(2);
	expect(calls().filter((c) => c.endsWith("/content"))).toHaveLength(2);
	control.enqueue({}, {}, {}, {}, {}, { hold: "cleanup", status: 500 });
	const pending = create({ target: "liff" });
	await held(control, "cleanup");
	const id = state().userMenus.get(owner);
	try {
		expect(id).not.toBe(old);
		expect(await stored()).toMatchObject({ richMenuId: id, unfinishedMenuId: old });
		expect(calls().at(-1)).toBe(`DELETE ${menuPath}/${old}`);
	} finally {
		control.release("cleanup");
	}
	expect(await json(await pending)).toMatchObject({
		richMenuId: id,
		cleanupFailedId: old,
		unfinishedMenuId: old,
	});
	expect(state().menus.size).toBe(2);
	expect(state().userMenus.get(owner)).toBe(id);
});
it("checks linked, displaced, missing and unconfigured menus without writing", async () => {
	expect(await json(await check())).toEqual({ ...empty, exists: false, linked: false });
	expect(calls()).toEqual([]);
	const { richMenuId: id } = await json(await create());
	const original = await stored();
	const checked = await json(await check());
	expect(richMenuCheckSchema.parse(checked)).toEqual(checked);
	expect(checked).toMatchObject({ exists: true, linked: true, richMenuId: id });
	state().userMenus.delete(owner);
	expect(await json(await check())).toMatchObject({ exists: true, linked: false });
	state().userMenus.set(owner, foreign);
	expect(await json(await check())).toMatchObject({ exists: true, linked: false });
	state().menus.delete(id);
	expect(await json(await check())).toMatchObject({ exists: false, linked: false });
	expect(await stored()).toEqual(original);
	state().userMenus.delete(owner);
	const replacement = await json(await create());
	expect(replacement.cleanupFailedId).toBeNull();
	expect(state().userMenus.get(owner)).toBe(replacement.richMenuId);
});
it("unlinks only our own menu and clears all four fields, even if already gone", async () => {
	const before = await stored();
	for (const linked of ["ours", "other", "gone"]) {
		const { richMenuId: id } = await json(await create({ replace: true }));
		if (linked === "other") state().userMenus.set(owner, foreign);
		if (linked === "gone") {
			state().menus.delete(id);
			state().userMenus.delete(owner);
		}
		const start = calls().length;
		const removed = await json(await remove());
		expect(richMenuRemoveSchema.parse(removed)).toEqual(removed);
		expect(removed).toEqual(empty);
		expect(await stored()).toEqual(before);
		expect(calls().slice(start)).toEqual([
			`GET ${userPath}`,
			...(linked === "ours" ? [`DELETE ${userPath}`] : []),
			`DELETE ${menuPath}/${id}`,
		]);
		expect(state().userMenus.get(owner)).toBe(linked === "other" ? foreign : undefined);
		expect(state().menus.size).toBe(0);
		await json(await remove());
		expect(calls().at(-1)).toBe(`DELETE ${menuPath}/${id}`);
	}
});
it("retains the ID after a failed removal and protects a concurrent replacement", async () => {
	const { control } = mock();
	await json(await create());
	const original = await stored();
	control.enqueue({}, { status: 500 });
	await json(await remove(), 502);
	expect(await stored()).toEqual(original);
	control.enqueue({}, { status: 404 }, { status: 500 });
	expect((await json(await remove(), 502)).error.details.status).toBe(500);
	expect(await stored()).toEqual(original);
	control.enqueue({}, {}, { hold: "delete" });
	const pending = remove();
	await held(control, "delete");
	const next = await edit({ richMenuId: foreign });
	control.release("delete");
	await reason(pending, "line_changed");
	expect(await stored()).toEqual(next);
});

it("rejects malformed, duplicate and mismatched menu IDs without touching the saved menu", async () => {
	const { control } = mock();
	const { richMenuId } = await json(await create());
	const initial = await stored();
	for (const value of [richMenuId, foreign.slice(0, -1), `${foreign}a`, "../all"]) {
		control.enqueue({}, { value: { richMenuId: value } });
		expect((await json(await create(), 502)).error.details.reason).toBe("malformed");
		expect(calls().at(-1)).toBe(`POST ${menuPath}`);
	}
	control.enqueue({ value: { ...state().menus.get(richMenuId), richMenuId: foreign } });
	expect((await json(await check(), 502)).error.details.reason).toBe("malformed");
	expect(await stored()).toEqual(initial);
	expect(state().userMenus.get(owner)).toBe(richMenuId);
});

it("does not interpret a token endpoint 404 as a missing menu or expose reflected credentials", async () => {
	const { control } = mock();
	const before = await edit({ richMenuId: foreign });
	control.enqueue({ status: 404 });
	await json(await check(), 502);
	expect(await stored()).toEqual(before);
	const secret = "1234567890abcdef",
		bearer = "feed".repeat(4);
	const { channelId } = lineChannel(mock(), "12345", secret);
	await edit({
		...empty,
		channelId,
		channelSecretEncrypted: encryptSecret(runtime.ctx.masterKey, secret),
	});
	for (const reflected of [secret, bearer]) {
		runtime.ctx.lineTokens.clear();
		control.enqueue(
			{ value: { token_type: "Bearer", access_token: bearer, expires_in: 900 } },
			{ value: {} },
			{ value: { richMenuId: `richmenu-${reflected.repeat(2)}` } },
		);
		const result = await json(await create(), 502);
		expect(result.error.details.reason).toBe("malformed");
		expect(JSON.stringify(result)).not.toContain(reflected);
		expect((await stored()).richMenuId).toBeNull();
	}
});

it("records a failed rollback without losing the upload error and removes the unfinished menu", async () => {
	const { control } = mock();
	const warning = vi.spyOn(runtime.ctx.log, "warn");
	control.enqueue({}, {}, {}, { status: 400 }, {}, { status: 503 });
	const listener = vi.fn();
	const stop = runtime.ctx.events.subscribe(listener);
	const failure = await json(await create(), 502);
	stop();
	expect(listener.mock.calls).toEqual([[{ type: "system" }]]);
	const [id] = state().menus.keys();
	expect(id).toBeTruthy();
	expect(failure.error.details).toMatchObject({ status: 400, unfinishedMenuId: id });
	expect(calls().at(-1)).toBe(`DELETE ${menuPath}/${id}`);
	expect(warning).toHaveBeenCalledWith(expect.any(String), { richMenuId: id });
	expect(state().images.size).toBe(0);
	expect(await stored()).toMatchObject({ richMenuId: null, unfinishedMenuId: id });
	expect((await json(await client.request("/api/settings"))).line.unfinishedMenuId).toBe(id);
	expect(await json(await check())).toMatchObject({
		exists: false,
		linked: false,
		unfinishedMenuId: id,
	});
	expect(calls()).toHaveLength(6);
	await json(await remove());
	expect(state().menus.size).toBe(0);
	expect((await stored()).unfinishedMenuId).toBeNull();
});
it("keeps the upload failure if another unfinished ID arrives during rollback", async () => {
	const { control } = mock();
	const warning = vi.spyOn(runtime.ctx.log, "warn");
	control.enqueue({}, {}, {}, { status: 400 }, {}, { hold: "deletion" });
	const pending = create();
	await held(control, "deletion");
	const id = (await stored()).unfinishedMenuId;
	await edit({ unfinishedMenuId: foreign });
	control.release("deletion");
	expect((await json(await pending, 502)).error.details.status).toBe(400);
	expect(warning).toHaveBeenCalledWith("Could not clear the unfinished LINE menu ID.", {
		richMenuId: id,
	});
	expect((await stored()).unfinishedMenuId).toBe(foreign);
	expect(state().menus.size).toBe(0);
});
const settings = "/api/settings/line";
const input = {
	enabled: true,
	channelId: "1234567890",
	channelSecret: "test-channel-secret",
	liff,
	webhook: { enabled: true },
};
async function put(patch: object, version: string | null) {
	return json(
		await client.request(settings, {
			method: "PUT",
			body: JSON.stringify({ ...input, channelSecret: null, base: { version }, ...patch }),
		}),
	);
}
async function external(channelId = input.channelId, channelSecret = input.channelSecret) {
	const token = await json(
		await fetch(`${mock().url}/oauth2/v3/token`, {
			method: "POST",
			body: new URLSearchParams({
				client_id: channelId,
				client_secret: channelSecret,
				grant_type: "client_credentials",
			}),
		}),
	);
	return (route: string, method = "GET", body?: RequestInit["body"], mime = "application/json") =>
		fetch(mock().url + route, {
			method,
			headers: {
				Authorization: `Bearer ${token.access_token}`,
				"Content-Type": mime,
			},
			...(body === undefined ? {} : { body }),
		});
}
async function otherTool() {
	const call = await external();
	const data = {
		size: { width: 2500, height: 843 },
		selected: true,
		name: "Other tool",
		chatBarText: "Open",
		areas: [
			{
				bounds: { x: 0, y: 0, width: 2500, height: 843 },
				action: { type: "uri", uri: "https://example.org/" },
			},
		],
	};
	const { richMenuId } = await json(await call(menuPath, "POST", JSON.stringify(data)));
	const bytes = await readFile("src/server/line/richmenu/en.png");
	await json(
		await call(`${menuPath}/${richMenuId}/content`, "POST", new Uint8Array(bytes), "image/png"),
	);
	return {
		id: richMenuId,
		link: async () => json(await call(`${userPath}/${richMenuId}`, "POST")),
	};
}
it("does not unlink another tool on retry after a rejected unlink", async () => {
	const initial = await json(await create());
	const tool = await otherTool();
	const { control } = mock();
	control.enqueue({}, { status: 401 }, { hold: "refresh" });
	const pending = remove();
	await held(control, "refresh");
	try {
		expect(control.requests.at(-1)?.path).toBe("/oauth2/v3/token");
		await tool.link();
		expect(state().userMenus.get(owner)).toBe(tool.id);
	} finally {
		control.release("refresh");
	}
	await json(await pending);
	expect(calls().slice(-6)).toEqual([
		`GET ${userPath}`,
		`DELETE ${userPath}`,
		"POST /oauth2/v3/token",
		`POST ${userPath}/${tool.id}`,
		`GET ${userPath}`,
		`DELETE ${menuPath}/${initial.richMenuId}`,
	]);
	expect(state().menus.has(initial.richMenuId)).toBe(false);
	expect(state().menus.has(tool.id)).toBe(true);
	expect(state().userMenus.get(owner)).toBe(tool.id);
});
it("requires confirmation again if a foreign menu appeared during link retry", async () => {
	const tool = await otherTool();
	const { control } = mock();
	control.enqueue({}, {}, {}, {}, {}, { status: 401 }, { hold: "refresh" });
	const pending = create();
	await held(control, "refresh");
	try {
		expect(control.requests.at(-1)?.path).toBe("/oauth2/v3/token");
		await tool.link();
		expect(state().userMenus.get(owner)).toBe(tool.id);
	} finally {
		control.release("refresh");
	}
	const res = await pending;
	expect.soft(state().userMenus.get(owner)).toBe(tool.id);
	expect.soft((await stored()).richMenuId).toBeNull();
	expect((await json(res, 409)).error.details.reason).toBe("line_menu_replace");
	expect(calls().at(-2)).toBe(`GET ${userPath}`);
	expect([...state().menus.keys()]).toEqual([tool.id]);
});
it("keeps the existing owner link if the secret changes during replacement upload", async () => {
	const old = await json(await create());
	const { control } = mock();
	control.enqueue({}, {}, { hold: "upload" });
	const pending = create();
	await held(control, "upload");
	try {
		expect(control.requests.at(-1)?.path).toMatch(/\/content$/);
		await put({ channelSecret: input.channelSecret }, (await stored()).version);
	} finally {
		control.release("upload");
	}
	expect((await json(await pending, 409)).error.details.reason).toBe("line_changed");
	expect((await stored()).richMenuId).toBe(old.richMenuId);
	expect([...state().menus.keys()]).toEqual([old.richMenuId]);
	expect(await json(await check())).toMatchObject({ exists: true, linked: true });
});
it("rejects a CLI creation in a second process while the installation reservation is held", async () => {
	// The reservation is shared through the database. It is held here directly: a creation held at a
	// LINE request ends at that request's 10 s limit when the second process is slow to start.
	const holder = randomUUID();
	await reserve(holder, Date.now() + 600000);
	try {
		const cli = promisify(execFile)(
			process.execPath,
			["src/cli/main.ts", "line", "rich-menu", "create", "--json", "--data-dir", runtime.dataDir],
			{
				env: cliEnv({
					...cliStorage(runtime.dataDir),
					MYNETWORK_PUBLIC_URL: base,
					MYNETWORK_TEST_LINE_ORIGIN: mock().url,
				}),
			},
		);
		await expect(cli).rejects.toMatchObject({
			code: 1,
			stderr: expect.stringContaining("Already working on the LINE menu"),
		});
		expect(calls()).toEqual([]);
		expect((await reservation()).holder).toBe(holder);
	} finally {
		await reserve(holder, Date.now() - 1);
	}
	const { richMenuId } = await json(await create());
	expect((await stored()).richMenuId).toBe(richMenuId);
	expect([...state().menus.keys()]).toEqual([richMenuId]);
	expect(state().userMenus.get(owner)).toBe(richMenuId);
});
it("does not install a new menu after the owner turns LINE off during validation", async () => {
	const { control } = mock();
	control.enqueue({}, { hold: "validate" });
	const pending = create();
	await held(control, "validate");
	try {
		await put({ enabled: false }, (await stored()).version);
	} finally {
		control.release("validate");
	}
	const response = await pending;
	expect((await stored()).enabled).toBe(false);
	expect.soft(control.requests.slice(2).map((r) => `${r.method} ${r.path}`)).toEqual([]);
	expect.soft(state().userMenus.has(owner)).toBe(false);
	expect.soft((await stored()).richMenuId).toBeNull();
	expect((await json(response, 409)).error.details.reason).toBe("line_changed");
});
it("does not link the former LIFF app after the LIFF ID is changed during validation", async () => {
	const { control } = mock();
	control.enqueue({}, { hold: "validate" });
	const pending = create({ target: "liff" });
	await held(control, "validate");
	try {
		await put({ liff: { ...input.liff, liffId: "123-efgh5678" } }, (await stored()).version);
	} finally {
		control.release("validate");
	}
	const response = await pending;
	expect((await stored()).liff.liffId).toBe("123-efgh5678");
	expect(calls()).toHaveLength(2);
	expect.soft([...state().menus.values()].map((m) => m.areas[0]?.action)).toEqual([]);
	expect((await json(response, 409)).error.details.reason).toBe("line_changed");
});
it("flags an uncertain create when the remote succeeded but its response was lost", async () => {
	const send = globalThis.fetch;
	vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
		const res = await send(url, init);
		if (init?.method === "POST" && String(url) === mock().url + menuPath) {
			await res.arrayBuffer();
			throw new TypeError("Connection closed before reply");
		}
		return res;
	});
	const failure = await json(await create(), 502);
	vi.restoreAllMocks();
	expect(state().menus.size).toBe(1);
	expect((await stored()).richMenuId).toBeNull();
	await json(await create());
	expect(state().menus.size).toBe(2);
	expect(failure.error.message).toContain("may have been created");
	expect(failure.error.message).toContain("Retrying can leave a second menu");
	expect(failure.error.message).toContain("LINE console");
	expect(failure.error.message).toContain(at);
	expect(failure.error.message).toContain("My Network 2026-12-01");
	expect(failure.error.details).toMatchObject({
		creationUncertain: true,
		createdAt: at,
		name: "My Network 2026-12-01",
	});
	expect(calls().some((c) => c.includes("/list"))).toBe(false);
});
it.each(["?", "#"])("rejects a bare %s before publishing broken links", async (delimiter) => {
	const { loadConfig } = await import("../../config.ts");
	runtime.config.publicUrl = loadConfig({ MYNETWORK_PUBLIC_URL: `${base}${delimiter}` }).publicUrl;
	const res = await create();
	const actions = [...state().menus.values()].flatMap((m) => m.areas.map((a) => a.action));
	expect.soft(actions).toEqual([]);
	expect.soft(mock().control.requests.length).toBe(0);
	expect((await json(res, 409)).error.details.reason).toBe("https_required");
});
it("does not treat an ID-only response as a complete GET menu", async () => {
	const { richMenuId } = await json(await create());
	mock().control.enqueue({ value: { richMenuId } });
	expect((await json(await check(), 502)).error.details.reason).toBe("malformed");
});
it("keeps menu writes invisible to a previously opened Settings form", async () => {
	const form = await stored();
	const first = await json(await create());
	const saved = await put({ webhook: { enabled: false } }, form.version);
	expect(saved.richMenuId).toBe(first.richMenuId);
	await json(await remove());
	const after = await put({ webhook: { enabled: true } }, saved.version);
	expect(after.richMenuId).toBeNull();
	expect(after.richMenuTarget).toBeNull();
});
it("clears an actual menu on a second installation without calling LINE", async () => {
	const first = await json(await create());
	const { ctx } = runtime;
	const file = join(runtime.dataDir, "menu.zip");
	const count = mock().control.requests.length;
	await writeInstallationBackup(ctx, createWriteStream(file));
	const other = await createTestRuntime({
		MYNETWORK_MASTER_KEY: ctx.masterKey.toString("base64"),
		MYNETWORK_TEST_LINE_ORIGIN: mock().url,
	});
	try {
		await restoreInstallationBackup(other.ctx, file);
		expect(await readSetting(other.ctx.db, "line")).toMatchObject({
			enabled: false,
			richMenuId: null,
			richMenuTarget: null,
			richMenuCreatedAt: null,
			richMenuLanguage: null,
		});
	} finally {
		await other.dispose();
	}
	await restoreInstallationBackup(ctx, file);
	expect((await stored()).richMenuId).toBe(first.richMenuId);
	expect(mock().control.requests.length).toBe(count);
	expect(state().userMenus.get(owner)).toBe(first.richMenuId);
});
it("keeps the original channel link if PUT switches channels before linking", async () => {
	const old = await json(await create());
	const { control } = mock();
	control.enqueue({}, {}, { hold: "upload" });
	const pending = create();
	await held(control, "upload");
	try {
		await put({ channelId: "9876", channelSecret: "different-secret" }, (await stored()).version);
	} finally {
		control.release("upload");
	}
	expect((await json(await pending, 409)).error.details.reason).toBe("line_changed");
	expect(await stored()).toMatchObject({ channelId: "9876", richMenuId: null });
	expect([...state().menus.keys()]).toEqual([old.richMenuId]);
	expect(state().userMenus.get(owner)).toBe(old.richMenuId);
});
it("leaves an unrelated account default untouched across repeated create and remove", async () => {
	const tool = await otherTool();
	const call = await external();
	await json(await call(`/v2/bot/user/all/richmenu/${tool.id}`, "POST"));
	const before = mock().control.requests.length;
	await json(await create());
	await json(await create());
	await json(await remove());
	await json(await remove());
	expect(state().defaultMenu).toBe(tool.id);
	expect([...state().menus.keys()]).toEqual([tool.id]);
	expect(
		mock()
			.control.requests.slice(before)
			.some((r) => r.path.includes("/user/all/")),
	).toBe(false);
});
it("can retry a failed deletion after a completed unlink", async () => {
	const old = await json(await create());
	mock().control.enqueue({}, {}, { status: 500 });
	await json(await remove(), 502);
	expect(await json(await check())).toMatchObject({
		richMenuId: old.richMenuId,
		exists: true,
		linked: false,
	});
	await json(await remove());
	expect((await stored()).richMenuId).toBeNull();
	expect(state().menus.size).toBe(0);
});

// Drain the successful response before breaking the connection. A delay before
// the emulator handles the request cannot simulate a lost acknowledgement.
function loseLink(after: (id: string) => Promise<void> | void = () => {}) {
	const send = globalThis.fetch;
	let sent = 0;
	vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
		const response = await send(url, init);
		if (init?.method === "POST" && String(url).includes(`${userPath}/`) && ++sent === 1) {
			await response.arrayBuffer();

			await after(String(state().userMenus.get(owner)));
			throw new TypeError("Connection closed before reply");
		}
		return response;
	});
}
it("commits the confirmed replacement when only its link reply was lost", async () => {
	const old = await json(await create());
	loseLink();
	const result = await json(await create());
	expect(result.richMenuId).not.toBe(old.richMenuId);
	expect((await stored()).richMenuId).toBe(result.richMenuId);
	expect([...state().menus.keys()]).toEqual([result.richMenuId]);
	expect(state().userMenus.get(owner)).toBe(result.richMenuId);
	expect(calls().slice(-3)).toEqual([
		`POST ${userPath}/${result.richMenuId}`,
		`GET ${userPath}`,
		`DELETE ${menuPath}/${old.richMenuId}`,
	]);
});
it("cleans up without relinking when LINE still reports the previous menu", async () => {
	const { richMenuId } = await json(await create());
	mock().control.enqueue({}, {}, {}, {}, { status: 500 });
	const failure = await json(await create(), 502);
	expect(failure.error.details).toMatchObject({ status: 500, reason: "server" });
	expect(calls().slice(-3, -1)).toEqual([`GET ${userPath}`, `GET ${userPath}`]);
	expect(state().userMenus.get(owner)).toBe(richMenuId);
	expect(await stored()).toMatchObject({ richMenuId, unfinishedMenuId: null });
	expect([...state().menus.keys()]).toEqual([richMenuId]);
});
it("leaves the saved menu unlinked after a lost reply with no assignment and replaces it on retry", async () => {
	const { richMenuId } = await json(await create());
	loseLink(() => {
		state().userMenus.delete(owner);
	});
	const start = calls().length;
	expect((await json(await create(), 502)).error.details.reason).toBe("server");
	expect(
		calls()
			.slice(start)
			.filter((c) => c.startsWith(`POST ${userPath}/`)),
	).toHaveLength(1);
	expect(state().userMenus.has(owner)).toBe(false);
	expect([...state().menus.keys()]).toEqual([richMenuId]);
	expect(await json(await check())).toMatchObject({
		richMenuId,
		exists: true,
		linked: false,
		unfinishedMenuId: null,
	});
	const next = await json(await create());
	expect([...state().menus.keys()]).toEqual([next.richMenuId]);
	expect(state().userMenus.get(owner)).toBe(next.richMenuId);
});
it("preserves a newer personal choice after loss of a link reply", async () => {
	const tool = await otherTool();
	const { richMenuId } = await json(await create());
	let newId = "";
	loseLink(async (id) => {
		newId = id;
		await tool.link();
	});
	const failure = await json(await create(), 502);
	expect(failure.error.details.reason).toBe("server");
	expect(state().userMenus.get(owner)).toBe(tool.id);
	expect([...state().menus.keys()]).toEqual([tool.id, richMenuId]);
	expect(calls().slice(-4)).toEqual([
		`POST ${userPath}/${tool.id}`,
		`GET ${userPath}`,
		`GET ${userPath}`,
		`DELETE ${menuPath}/${newId}`,
	]);
});
async function interruptedReplacement(linked: boolean) {
	const { richMenuId } = await json(await create());
	let leftover = "";
	loseLink((id) => {
		leftover = id;
		if (!linked) state().userMenus.set(owner, richMenuId);
		mock().control.enqueue({ status: 503 }, { status: 500 });
	});
	const failure = await json(await create(), 502);
	expect(failure.error.details).toMatchObject({ status: 503, unfinishedMenuId: leftover });
	expect(calls().slice(-3)).toEqual([
		`POST ${userPath}/${leftover}`,
		`GET ${userPath}`,
		`GET ${userPath}`,
	]);
	expect([...state().menus.keys()]).toEqual([richMenuId, leftover]);
	expect(state().userMenus.get(owner)).toBe(linked ? leftover : richMenuId);
	expect((await json(await client.request("/api/settings"))).line).toMatchObject({
		richMenuId,
		unfinishedMenuId: leftover,
	});
	return { richMenuId, leftover };
}
it.each([true, false])(
	"clears a leftover after two failed reads before creating again (linked: %s)",
	async (linked) => {
		const { richMenuId, leftover } = await interruptedReplacement(linked);
		const start = calls().length;
		const next = await json(await create());
		expect(calls().slice(start)).toEqual([
			`POST ${menuPath}/validate`,
			`GET ${userPath}`,
			...(linked ? [`DELETE ${userPath}`] : []),
			`DELETE ${menuPath}/${leftover}`,
			`POST ${menuPath}`,
			`POST ${menuPath}/${next.richMenuId}/content`,
			`GET ${userPath}`,
			`POST ${userPath}/${next.richMenuId}`,
			`DELETE ${menuPath}/${richMenuId}`,
		]);
		expect([...state().menus.keys()]).toEqual([next.richMenuId]);
		expect(state().userMenus.get(owner)).toBe(next.richMenuId);
		expect(await stored()).toMatchObject({ richMenuId: next.richMenuId, unfinishedMenuId: null });
	},
);
it("stops before creation and retains both IDs when leftover deletion fails", async () => {
	const { leftover } = await interruptedReplacement(true);
	const before = await stored();
	const start = calls().length;
	mock().control.enqueue({}, {}, {}, { status: 503 });
	expect((await json(await create(), 502)).error.details.status).toBe(503);
	expect(calls().slice(start)).toEqual([
		`POST ${menuPath}/validate`,
		`GET ${userPath}`,
		`DELETE ${userPath}`,
		`DELETE ${menuPath}/${leftover}`,
	]);
	expect(await stored()).toEqual(before);
});
it("removes the leftover before the saved menu, which a failed removal leaves in place", async () => {
	const { richMenuId, leftover } = await interruptedReplacement(true);
	const before = await stored();
	mock().control.enqueue({}, {}, { status: 503 });
	expect((await json(await remove(), 502)).error.details.status).toBe(503);
	expect([...state().menus.keys()]).toEqual([richMenuId, leftover]);
	expect(await stored()).toEqual(before);
	expect(await json(await remove())).toEqual(empty);
	expect(state().menus.size).toBe(0);
});
it("clears a replaced menu ID before sending the next creation request", async () => {
	const { control } = mock();
	const old = await json(await create());
	control.enqueue({}, {}, {}, {}, {}, { status: 503 });
	const saved = await json(await create());
	expect(saved.cleanupFailedId).toBe(old.richMenuId);
	control.enqueue({}, {}, {}, { hold: "new" });
	const pending = create();
	await held(control, "new");
	try {
		expect(calls().at(-1)).toBe(`POST ${menuPath}`);
		expect(await stored()).toMatchObject({ richMenuId: saved.richMenuId, unfinishedMenuId: null });
		expect([...state().menus.keys()]).toEqual([saved.richMenuId]);
	} finally {
		control.release("new");
	}
	const next = await json(await pending);
	expect([...state().menus.keys()]).toEqual([next.richMenuId]);
});
it("unlinks and deletes the new menu if only the confirmation read fails", async () => {
	const { richMenuId } = await json(await create());
	let id = "";
	loseLink((menu) => {
		id = menu;
		mock().control.enqueue({ status: 503 });
	});
	const failure = await json(await create(), 502);
	expect(failure.error.details.status).toBe(503);
	expect(failure.error.details).not.toHaveProperty("unfinishedMenuId");
	expect(calls().slice(-5)).toEqual([
		`POST ${userPath}/${id}`,
		`GET ${userPath}`,
		`GET ${userPath}`,
		`DELETE ${userPath}`,
		`DELETE ${menuPath}/${id}`,
	]);
	expect(await stored()).toMatchObject({ richMenuId, unfinishedMenuId: null });
	expect(state().userMenus.has(owner)).toBe(false);
	expect([...state().menus.keys()]).toEqual([richMenuId]);
});
it.each([
	{ webhook: { enabled: true, userId: other } },
	{ channelId: "333" },
	{ richMenuId: foreign },
])("unlinks only the replacement when commit refuses a change to %j", async (patch) => {
	const first = await json(await create());
	const { control } = mock();
	control.enqueue({}, {}, {}, {}, { hold: "link" });
	const pending = create();
	await held(control, "link");
	const next = await edit(patch);
	const id = next.unfinishedMenuId;
	control.release("link");
	await reason(pending, "line_changed");
	expect(calls().slice(-4)).toEqual([
		`POST ${userPath}/${id}`,
		`GET ${userPath}`,
		`DELETE ${userPath}`,
		`DELETE ${menuPath}/${id}`,
	]);
	expect(await stored()).toEqual({ ...next, unfinishedMenuId: null });
	expect(state().userMenus.has(owner)).toBe(false);
	expect([...state().menus.keys()]).toEqual([first.richMenuId]);
});
it("publishes a system event for each saved menu change and none for checks or no-ops", async () => {
	const listener = vi.fn();
	const stop = runtime.ctx.events.subscribe(listener);
	await json(await create({ target: "invalid" }), 400);
	await json(await check());
	await json(await remove());
	expect(listener).not.toHaveBeenCalled();
	mock().control.enqueue({}, {}, {}, { status: 400 }, {}, { status: 503 });
	const { unfinishedMenuId } = (await json(await create(), 502)).error.details;
	expect(listener).toHaveBeenCalledTimes(1);
	const next = await json(await create());
	expect(listener).toHaveBeenCalledTimes(4);
	expect(state().menus.has(unfinishedMenuId)).toBe(false);
	expect([...state().menus.keys()]).toEqual([next.richMenuId]);
	expect((await stored()).unfinishedMenuId).toBeNull();
	await json(await create());
	expect(listener).toHaveBeenCalledTimes(7);
	await json(await check());
	expect(listener).toHaveBeenCalledTimes(7);
	mock().control.enqueue({}, {}, { status: 400 });
	await json(await create(), 502);
	expect(listener).toHaveBeenCalledTimes(9);
	await json(await remove());
	expect(listener).toHaveBeenCalledTimes(10);
	await json(await remove());
	stop();
	expect(listener.mock.calls).toEqual(Array(10).fill([{ type: "system" }]));
});
it.runIf(TEST_DIALECT === "sqlite")(
	"makes each write visible to a second connection before announcing it",
	async () => {
		// Read synchronously in the listener so a later commit cannot hide an early event.
		const reader = new SqliteDatabase(join(runtime.dataDir, "my-network.db"), { readonly: true });
		const read = reader.prepare("SELECT value_json FROM setting WHERE key = 'line'").pluck();
		const seen: (string | null)[][] = [];
		const stop = runtime.ctx.events.subscribe(() => {
			const { richMenuId, unfinishedMenuId } = JSON.parse(String(read.get()));
			seen.push([richMenuId, unfinishedMenuId]);
		});
		try {
			const { richMenuId: a } = await json(await create());
			const { richMenuId: b } = await json(await create());
			await json(await remove());
			expect(seen).toEqual([
				[null, a],
				[a, null],
				[a, b],
				[b, a],
				[b, null],
				[null, null],
			]);
		} finally {
			stop();
			reader.close();
		}
	},
);
it("keeps a normalized public path prefix for all browser buttons", async () => {
	runtime.config.publicUrl = "https://CARDS.example.org:443/old/../my%20network///";
	const { richMenuId } = await json(await create());
	expect(
		state()
			.menus.get(richMenuId)
			?.areas.map((a) => a.action),
	).toEqual(
		["capture", "cards", "people"].map((p) => ({
			type: "uri",
			uri: `${base}/my%20network/${p}?openExternalBrowser=1`,
		})),
	);
	expect((await json(await client.request("/api/settings"))).line).toMatchObject({
		webhookUrl: `${base}/my%20network/api/line/webhook`,
		liffEndpointUrl: `${base}/my%20network/line`,
	});
});
it("accepts zero-byte success responses to changes but requires a creation ID and full reads", async () => {
	const send = globalThis.fetch;
	let emptyAll = false;
	const seen: string[] = [];
	vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
		const response = await send(url, init);
		const path = new URL(String(url)).pathname;
		if (
			response.ok &&
			path.startsWith("/v2/") &&
			(emptyAll || (init?.method && path !== menuPath))
		) {
			await response.arrayBuffer();
			seen.push(path);
			return new Response(seen.length % 2 === 0 ? "" : null);
		}
		return response;
	});
	const { richMenuId } = await json(await create());
	await json(await remove());
	expect(seen).toEqual([
		`${menuPath}/validate`,
		`${menuPath}/${richMenuId}/content`,
		`${userPath}/${richMenuId}`,
		userPath,
		`${menuPath}/${richMenuId}`,
	]);
	await json(await create());
	emptyAll = true;
	for (const request of [check, create])
		expect((await json(await request(), 502)).error.details.reason).toBe("malformed");
});
it("requires every full menu field, valid areas and matching ID while allowing extra fields", async () => {
	const { richMenuId } = await json(await create());
	const menu = state().menus.get(richMenuId);
	if (!menu) throw Error();
	const area = menu.areas[0];
	if (!area) throw Error();
	const { control } = mock();
	for (const bad of [
		...Object.keys(menu).map((key) => ({ [key]: undefined })),
		{ size: { width: 0, height: 1 } },
		{ size: { width: 1, height: 0 } },
		{ areas: [] },
		{ areas: Array(21).fill(area) },
		{ areas: [{ ...area, action: {} }] },
		{ areas: [{ ...area, bounds: {} }] },
		...[{ x: -1 }, { y: -1 }, { width: 0 }, { height: 0 }].map((patch) => ({
			areas: [{ ...area, bounds: { ...area.bounds, ...patch } }],
		})),
	]) {
		control.enqueue({ value: { ...menu, ...bad } });
		expect((await json(await check(), 502)).error.details.reason).toBe("malformed");
	}
	control.enqueue({
		value: { ...menu, extra: true, areas: Array(20).fill({ ...area, extra: "field" }) },
	});
	expect(await json(await check())).toMatchObject({ exists: true, linked: true });
});
it("honors replacement confirmation when a different foreign menu appears during token refresh", async () => {
	const a = await otherTool(),
		b = await otherTool();
	await a.link();
	const { control } = mock();
	control.enqueue({}, {}, {}, {}, {}, { status: 401 }, { hold: "refresh" });
	const pending = create({ replace: true });
	await held(control, "refresh");
	try {
		await b.link();
	} finally {
		control.release("refresh");
	}
	const { richMenuId } = await json(await pending);
	expect(state().userMenus.get(owner)).toBe(richMenuId);
	expect([...state().menus.keys()]).toEqual([a.id, b.id, richMenuId]);
	expect(calls().slice(-5)).toEqual([
		`POST ${userPath}/${richMenuId}`,
		"POST /oauth2/v3/token",
		`POST ${userPath}/${b.id}`,
		`GET ${userPath}`,
		`POST ${userPath}/${richMenuId}`,
	]);
	control.enqueue({}, {}, {}, {}, { status: 401 });
	await json(await create({ replace: true }));
});
it("asks for replacement confirmation before checking for simultaneous settings changes", async () => {
	const tool = await otherTool();
	await tool.link();
	const { control } = mock();
	control.enqueue({}, {}, {}, {}, { hold: "lookup" });
	const pending = create();
	await held(control, "lookup");
	await edit({ enabled: false });
	control.release("lookup");
	await reason(pending, "line_menu_replace");
	expect(state().userMenus.get(owner)).toBe(tool.id);
});
it("rechecks LINE and LIFF changes at validation, immediately before linking and at commit", async () => {
	const { control } = mock();
	const original = await stored();
	const first = await json(await create());
	const base = await stored();
	for (const index of [0, 3, 4]) {
		for (const patch of [
			{ enabled: false },
			...[{ enabled: false }, { loginChannelId: "567" }, { liffId: "123-New12345" }].map((p) => ({
				liff: { ...original.liff, ...p },
			})),
		]) {
			await edit(base);
			const start = calls().length;
			const hold = randomUUID();
			control.enqueue(...Array.from({ length: index }, () => ({})), { hold });
			const pending = create({ target: "liff" });
			await held(control, hold);
			await edit(patch);
			control.release(hold);
			await reason(pending, "line_changed");
			expect(
				calls()
					.slice(start)
					.filter((c) => c.startsWith(`POST ${userPath}/`)),
			).toHaveLength(index === 4 ? 1 : 0);
			if (index === 0) expect(calls().slice(start)).toHaveLength(1);
			expect(state().userMenus.get(owner)).toBe(index === 4 ? undefined : first.richMenuId);
			expect([...state().menus.keys()]).toEqual([first.richMenuId]);
			expect(await stored()).toEqual({ ...base, ...patch });
		}
	}
	await edit(base);
	control.enqueue({ hold: "browser" });
	const pending = create();
	await held(control, "browser");
	await edit({ liff: { ...original.liff, enabled: false } });
	control.release("browser");
	await json(await pending);
});
const reservationKey = "line_menu_reservation";
async function reservation() {
	const row = await runtime.ctx.db
		.selectFrom("auth_secret")
		.select("value_json")
		.where("key", "=", reservationKey)
		.executeTakeFirst();
	return row && JSON.parse(row.value_json);
}
async function reserve(holder: string, expires: number) {
	await writeTransaction(runtime.ctx.db, (tx) =>
		writeAuthSecret(tx, reservationKey, { holder, expires }, at),
	);
}
it("takes over an expired reservation and fences stale holders before creation and release", async () => {
	await reserve(randomUUID(), Date.now() - 1);
	await json(await check());
	const { control } = mock();
	const start = Date.now();
	control.enqueue({}, { hold: "validate" });
	const pending = create();
	await held(control, "validate");
	const active = await reservation();
	expect(active.expires - start).toBeGreaterThan(540000);
	const next = { holder: randomUUID(), expires: Date.now() + 50000 };
	await reserve(next.holder, next.expires);
	control.release("validate");
	await reason(pending, "line_menu_busy");
	expect(calls()).toHaveLength(2);
	expect(await reservation()).toEqual(next);
	await reserve(next.holder, Date.now() - 1);
	await json(await check());
	expect(await reservation()).toBeUndefined();
});
it("checks the expiry of the current holder even without takeover", async () => {
	const { control } = mock();
	control.enqueue({}, { hold: "validate" });
	const pending = create();
	await held(control, "validate");
	await reserve((await reservation()).holder, Date.now() - 1);
	control.release("validate");
	await reason(pending, "line_menu_busy");
	expect(calls()).toHaveLength(2);
});
it("fences expired operations before upload retry, linking, cleanup and commit", async () => {
	const { control } = mock();
	for (const stage of ["upload", "link", "commit"]) {
		const start = calls().length;
		const hold = randomUUID();
		control.enqueue(
			...(start ? [] : [{}]),
			{},
			{},
			...(stage === "upload" ? [{ status: 401 }] : [{}, ...(stage === "commit" ? [{}] : [])]),
			{ hold },
		);
		const pending = create();
		await held(control, hold);
		const id = (await stored()).unfinishedMenuId;
		expect(id).toBeTruthy();
		const holder = randomUUID();
		await reserve(holder, Date.now() + 60000);
		control.release(hold);
		await reason(pending, "line_menu_busy");
		const after = calls().slice(start);
		expect(after.filter((c) => c.endsWith("/content"))).toHaveLength(1);
		expect(after.filter((c) => c.startsWith(`POST ${userPath}/`))).toHaveLength(
			stage === "commit" ? 1 : 0,
		);
		expect(after.some((c) => c.startsWith("DELETE"))).toBe(false);
		expect(await stored()).toMatchObject({ richMenuId: null, unfinishedMenuId: id });
		await reserve(holder, Date.now() - 1);
		await json(await remove());
	}
});
it("checks the reservation before unlink and again before deletion", async () => {
	const { control } = mock();
	const { richMenuId } = await json(await create());
	for (const stage of ["read", "unlink"]) {
		control.enqueue(...(stage === "unlink" ? [{}] : []), { hold: stage });
		const pending = remove();
		await held(control, stage);
		const holder = randomUUID();
		await reserve(holder, Date.now() + 60000);
		control.release(stage);
		await reason(pending, "line_menu_busy");
		expect(state().userMenus.has(owner)).toBe(stage === "read");
		expect(state().menus.has(richMenuId)).toBe(true);
		await reserve(holder, Date.now() - 1);
	}
});
it("keeps another unfinished ID if a restore changes it during creation or linking", async () => {
	const { control } = mock();
	for (const index of [1, 4]) {
		await edit(empty);
		const hold = randomUUID();
		control.enqueue(...(calls().length ? [] : [{}]), ...Array.from({ length: index }, () => ({})), {
			hold,
		});
		const pending = create();
		await held(control, hold);
		await edit({ unfinishedMenuId: foreign });
		control.release(hold);
		await reason(pending, "line_changed");
		expect((await stored()).unfinishedMenuId).toBe(foreign);
		expect(state().menus.size).toBe(0);
	}
	await edit({ unfinishedMenuId: "../user/all" });
	await json(await remove(), 502);
});
it("does not attach an ID to a new channel when the create response arrives late", async () => {
	const { control } = mock();
	control.enqueue({}, {}, { hold: "creating" });
	const pending = create();
	await held(control, "creating");
	await put({ channelId: "9876", channelSecret: "different-secret" }, (await stored()).version);
	control.release("creating");
	await reason(pending, "line_changed");
	expect((await stored()).unfinishedMenuId).toBeNull();
	expect(calls().some((c) => c.endsWith("/content"))).toBe(false);
	expect(state().menus.size).toBe(0);
});
it("rejects a stale reservation before journaling the returned ID", async () => {
	const { control } = mock();
	control.enqueue({}, {}, { hold: "creating" });
	const pending = create();
	await held(control, "creating");
	await reserve(randomUUID(), Date.now() + 60000);
	control.release("creating");
	const result = await json(await pending, 409);
	expect(result.error.details).toMatchObject({
		reason: "line_menu_busy",
		unfinishedMenuId: [...state().menus.keys()][0],
	});
	expect((await stored()).unfinishedMenuId).toBeNull();
	expect(calls()).toHaveLength(4);
	expect(calls().at(-1)).toBe(`GET ${userPath}`);
});
it("distinguishes a rejected creation from an uncertain server failure", async () => {
	const { control } = mock();
	control.enqueue({}, {}, { status: 400 }, {}, { status: 500 });
	expect((await json(await create(), 502)).error.details).not.toHaveProperty("creationUncertain");
	expect((await json(await create(), 502)).error.details).toMatchObject({
		creationUncertain: true,
		status: 500,
	});
});
