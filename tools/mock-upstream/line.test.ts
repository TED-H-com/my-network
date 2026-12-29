import { createHmac } from "node:crypto";
import { createServer } from "node:http";
import { buffer } from "node:stream/consumers";
import { runInNewContext } from "node:vm";
import sharp from "sharp";
import { beforeEach, expect, it } from "vitest";
import { lineChannel, useMockUpstream as mockUpstream } from "./testkit.ts";

const mock = mockUpstream();
const channelId = "123";
const secret = "test.secret&+";
const tokenPath = "/oauth2/v3/token";
const verify = "/oauth2/v2.1/verify";
const api = "/v2/bot/";
function form(path: string, values: Record<string, string>) {
	return fetch(mock().url + path, { method: "POST", body: new URLSearchParams(values) });
}
function token(client_secret = secret, grant_type = "client_credentials", client_id = channelId) {
	return form(tokenPath, { grant_type, client_id, client_secret });
}
let bearer: string;
function call(path: string, method = "GET", value?: unknown, type = "application/json") {
	return fetch(mock().url + api + path, {
		method,
		headers: { authorization: `Bearer ${bearer}`, "content-type": type },
		...(value !== undefined && {
			body: Buffer.isBuffer(value) ? new Uint8Array(value) : JSON.stringify(value),
		}),
	});
}
beforeEach(async () => {
	lineChannel(mock(), channelId, secret);
	bearer = ((await (await token()).json()) as { access_token: string }).access_token;
});
async function check(response: Response, status = 200) {
	expect(response.status).toBe(status);
	return response.json() as Promise<Record<string, unknown>>;
}
it("bounds the mock request body and rejects malformed JSON", async () => {
	const url = `${mock().url}${api}message/reply`;
	const send = (bytes: number) =>
		fetch(url, {
			method: "POST",
			headers: { authorization: `Bearer ${bearer}`, "Content-Type": "application/json" },
			body: new Uint8Array(bytes),
		});
	expect(await check(await send(32 * 1024 * 1024), 400)).toHaveProperty(
		"details.0.property",
		"body",
	);
	expect((await send(32 * 1024 * 1024 + 1)).status).toBe(413);
});
it("issues form-only stateless tokens, rejects bad clients and expires on the mock clock", async () => {
	const { control, url } = mock();
	expect(await check(await token())).toEqual({
		token_type: "Bearer",
		expires_in: 900,
		access_token: expect.any(String),
	});
	for (const response of [
		await token("bad"),
		await token(secret, "other"),
		await token(secret, "client_credentials", "999"),
		await fetch(url + tokenPath, {
			method: "POST",
			body: new URLSearchParams({
				client_id: channelId,
				client_secret: secret,
				grant_type: "client_credentials",
			}).toString(),
		}),
	]) {
		expect(await check(response, 400)).toMatchObject({
			error: "invalid_request",
			error_description: expect.any(String),
		});
	}
	expect(await check(await fetch(`${url + api}info`), 401)).toHaveProperty("message");
	control.line.now += 899999;
	expect(await check(await call("info"))).toEqual(control.line.state.bot);
	expect(control.requests.at(-1)).toMatchObject({
		provider: "line",
		operation: "line",
		authValid: true,
		responseStatus: 200,
	});
	control.line.now++;
	expect(await check(await call("info"), 401)).toHaveProperty("message");
	expect(JSON.stringify(control.requests)).not.toContain(secret);
	expect(JSON.stringify(control.requests)).not.toContain(bearer);
	control.reset();
	expect(control.line.state.channels.size).toBe(0);
	expect(control.requests).toHaveLength(0);
	lineChannel(mock(), channelId, secret);
	expect((await call("info")).status).toBe(401);
});
it("stores webhook endpoints and simulates the console check with and without an override", async () => {
	const path = "channel/webhook/endpoint",
		test = "channel/webhook/test";
	const endpoint = "https://cards.example.org/api/line/webhook";
	expect((await call(test, "POST")).status).toBe(400);
	expect((await call(test, "POST", { endpoint })).status).toBe(200);
	expect((await call(test, "POST", { endpoint: "invalid" })).status).toBe(400);
	expect((await call(path, "PUT", { endpoint: "bad" })).status).toBe(400);
	expect((await call(path, "PUT", { endpoint: endpoint.padEnd(500, "a") })).status).toBe(200);
	expect((await call(path, "PUT", { endpoint: endpoint.padEnd(501, "a") })).status).toBe(400);
	expect(await check(await call(path, "PUT", { endpoint }))).toEqual({});
	expect(await check(await call(path))).toEqual({ endpoint, active: false });
	for (const options of [undefined, { endpoint }]) {
		expect(await check(await call(test, "POST", options))).toEqual({
			success: true,
			timestamp: expect.any(String),
			statusCode: 200,
			reason: "OK",
			detail: "OK",
		});
	}
});
it("streams binary and non-image contents, delayed and larger than declared, until expiry", async () => {
	const line = mock().control.line;
	const bytes = Buffer.alloc(8000, 12);
	const path = "message/123/content";
	expect((await call(path)).status).toBe(404);
	line.state.contents.set("123", {
		bytes,
		contentType: "text/plain",
		bodyDelayMs: 40,
		gzip: true,
		expiresAt: line.now + 1,
	});
	const started = Date.now();
	const result = await call(path);
	expect(result.headers.get("content-type")).toBe("text/plain");
	expect(Number(result.headers.get("content-length"))).toBeLessThan(bytes.length);
	expect(Buffer.from(await result.arrayBuffer())).toEqual(bytes);
	expect(Date.now() - started).toBeGreaterThanOrEqual(35);
	line.now++;
	expect((await call(path)).status).toBe(404);
	const png = await picture(800, 250);
	line.state.contents.set("123", { bytes: png, contentType: "image/png" });
	expect(Buffer.from(await (await call(path)).arrayBuffer())).toEqual(png);
});
it("accepts one through five reply messages once per fresh token", async () => {
	const line = mock().control.line;
	const reply = (replyToken: string, count: number) =>
		call("message/reply", "POST", {
			replyToken,
			messages: Array(count).fill({ type: "text", text: "Hello" }),
		});
	for (const n of [1, 5]) {
		const token = line.issueReplyToken();
		expect((await check(await reply(token, n))).sentMessages).toHaveLength(n);
		expect(await check(await reply(token, n), 400)).toHaveProperty("message");
	}
	const lastMoment = line.issueReplyToken();
	const expired = line.issueReplyToken();
	expect((await reply(expired, 0)).status).toBe(400);
	expect((await reply(expired, 6)).status).toBe(400);
	line.now += 59999;
	expect((await reply(lastMoment, 1)).status).toBe(200);
	line.now++;
	expect((await reply(expired, 1)).status).toBe(400);
	expect(line.state.replies).toHaveLength(3);
});

const area = {
	bounds: { x: 0, y: 0, width: 800, height: 250 },
	action: { type: "uri", uri: "https://example.org" },
};
const menu = {
	name: "Capture",
	chatBarText: "Open",
	size: { width: 800, height: 250 },
	areas: [area],
	selected: false,
};
function picture(width: number, height: number, format: "png" | "jpeg" | "webp" = "png") {
	return sharp({ create: { width, height, channels: 3, background: "blue" } })
		.toFormat(format)
		.toBuffer();
}
it("requires the right fields and lengths for rich menu actions", async () => {
	const uri = "https://example.org/";
	const result = (action: unknown) =>
		call("richmenu/validate", "POST", { ...menu, areas: [{ ...area, action }] });
	for (const action of [
		{ type: "uri", uri: uri.padEnd(10000, "x") },
		{ type: "message", text: "Open" },
		{ type: "postback", data: "x".repeat(300) },
		{ type: "datetimepicker", mode: "date", data: "d" },
		{ type: "richmenuswitch", data: "next", richMenuAliasId: "a".repeat(32) },
		{ type: "clipboard", clipboardText: "x".repeat(1000) },
	])
		expect((await result(action)).status).toBe(200);
	for (const action of [
		{ type: "unknown" },
		{ type: "uri" },
		{ type: "uri", uri: "invalid" },
		{ type: "uri", uri: uri.padEnd(10001, "x") },
		{ type: "message", text: "" },
		{ type: "postback", data: "x".repeat(301) },
		{ type: "datetimepicker", mode: "other", data: "d" },
		{ type: "richmenuswitch", data: "next", richMenuAliasId: "" },
		{ type: "richmenuswitch", data: "next", richMenuAliasId: "a".repeat(33) },
		{ type: "clipboard", clipboardText: "" },
		{ type: "clipboard", clipboardText: "x".repeat(1001) },
	])
		expect(await check(await result(action), 400)).toHaveProperty("details.0.property");
});
it("validates rich menu fields, geometry, counts and text limits before creation", async () => {
	const small = [{ ...area, bounds: { x: 0, y: 0, width: 100, height: 100 } }];
	const validate = (data: unknown) => call("richmenu/validate", "POST", data);
	expect(
		(
			await validate({
				...menu,
				size: { width: 2500, height: 1000 },
				areas: Array(20).fill(area),
				name: "a".repeat(300),
				chatBarText: "b".repeat(14),
			})
		).status,
	).toBe(200);
	expect((await validate({ ...menu, size: { width: 870, height: 600 } })).status).toBe(200);
	for (const bad of [
		{ name: "" },
		{ chatBarText: "" },
		{ name: "a".repeat(301) },
		{ areas: [{ ...area, action: { type: "" } }] },
		...[{ x: -1 }, { y: -1 }, { width: 0 }, { height: 0 }].map((patch) => ({
			areas: [{ ...area, bounds: { ...area.bounds, ...patch } }],
		})),
		{ chatBarText: "a".repeat(15) },
		{ size: { width: 799, height: 250 }, areas: small },
		{ size: { width: 2501, height: 250 } },
		{ size: { width: 800, height: 249 }, areas: small },
		{ size: { width: 869, height: 600 } },
		{ areas: [] },
		{ areas: Array(21).fill(area) },
		{ areas: [{ ...area, bounds: { ...area.bounds, x: 1 } }] },
		{ areas: [{ ...area, bounds: { ...area.bounds, y: 1 } }] },
		{ areas: [{ bounds: area.bounds }] },
	]) {
		expect(await check(await validate({ ...menu, ...bad }), 400)).toHaveProperty(
			"details.0.property",
		);
	}
	expect(await check(await call("richmenu", "POST", {}), 400)).toHaveProperty("details");
	expect(mock().control.line.state.menus.size).toBe(0);
});
it("measures JPEG and PNG uploads, lists and deletes menus and sets or cancels the default", async () => {
	const state = mock().control.line.state;
	const all = "user/all/richmenu";
	const { richMenuId } = await check(await call("richmenu", "POST", menu));
	if (typeof richMenuId !== "string") throw Error("Missing rich menu ID");
	const path = `richmenu/${richMenuId}`;
	const upload = (data: Buffer, type = "image/png") => call(`${path}/content`, "POST", data, type);
	expect(await check(await call(path))).toEqual({ ...menu, richMenuId });
	expect(await check(await call("richmenu/list"))).toEqual({
		richmenus: [{ ...menu, richMenuId }],
	});
	expect((await call(`${all}/${richMenuId}`, "POST")).status).toBe(400);
	const png = await picture(800, 250);
	const padded = Buffer.alloc(1024 * 1024);
	png.copy(padded);
	for (const invalid of [
		Buffer.from("bad"),
		await picture(801, 250),
		await picture(800, 251),
		Buffer.concat([padded, Buffer.alloc(1)]),
	]) {
		expect(await check(await upload(invalid), 400)).toHaveProperty("details.0.property");
	}
	expect((await upload(await picture(800, 250, "webp"), "image/webp")).status).toBe(400);
	expect((await upload(png, "image/jpeg")).status).toBe(400);
	expect((await upload(padded)).status).toBe(200);
	expect(state.images.get(richMenuId)).toMatchObject({
		width: 800,
		height: 250,
		contentType: "image/png",
	});
	const jpeg = await picture(800, 250, "jpeg");
	expect((await upload(jpeg, "image/jpeg")).status).toBe(200);
	expect(state.images.get(richMenuId)?.bytes).toEqual(jpeg);
	expect((await call(`${all}/${richMenuId}`, "POST")).status).toBe(200);
	expect(await check(await call(all))).toEqual({ richMenuId });
	expect((await call(all, "DELETE")).status).toBe(200);
	expect((await call(all)).status).toBe(404);
	await call(`${all}/${richMenuId}`, "POST");
	expect((await call(path, "DELETE")).status).toBe(200);
	expect(state.defaultMenu).toBeNull();
	expect(state.images.size).toBe(0);
	for (const response of [
		await call(path),
		await call(path, "DELETE"),
		await upload(png),
		await call(`${all}/${richMenuId}`, "POST"),
	])
		expect(await check(response, 404)).toHaveProperty("message");
});
it("checks ID token audience, subject, nonce and expiration", async () => {
	const line = mock().control.line;
	const user_id = `U${"5".repeat(32)}`;
	line.state.users.set(user_id, { name: "Example Owner" });
	const id_token = line.issueIdToken("456", user_id, "once", line.now + 2000);
	const valid = { client_id: "456", id_token, nonce: "once", user_id };
	for (const fields of [valid, { client_id: "456", id_token }])
		expect(await check(await form(verify, fields))).toMatchObject({
			iss: "https://access.line.me",
			aud: "456",
			sub: user_id,
			nonce: "once",
			name: "Example Owner",
			amr: expect.any(Array),
			exp: expect.any(Number),
			iat: expect.any(Number),
		});
	for (const wrong of [
		{ id_token: "invalid" },
		{ client_id: "123" },
		{ user_id: "other" },
		{ nonce: "wrong" },
	])
		expect(await check(await form(verify, { ...valid, ...wrong }), 400)).toMatchObject({
			error: "invalid_request",
			error_description: expect.any(String),
		});
	line.now += 2000;
	expect(await check(await form(verify, valid), 400)).toHaveProperty(
		"error_description",
		"IdToken expired.",
	);
});
it("runs a configurable LIFF stand-in with and without a signed-in user", async () => {
	const { control, url } = mock();
	const state = control.line.state.liff;
	const liffId = "456-ABCdef12";
	state.ids.add(liffId);
	for (const loggedIn of [false, true]) {
		Object.assign(state, {
			loggedIn,
			inClient: loggedIn,
			userId: loggedIn ? "test-user" : null,
			token: loggedIn ? "test-token" : null,
		});
		const script = await (await fetch(`${url}/liff/edge/2/sdk.js`)).text();
		expect(script).toMatch(/^\/\/ Test stand-in/);
		const liff = runInNewContext(`${script}\nwindow.liff`, {
			window: { location: { pathname: "/line", search: "" } },
			URLSearchParams,
		});
		await expect(liff.init({ liffId: "other" })).rejects.toThrow();
		await liff.init({ liffId });
		expect(liff.isInClient()).toBe(loggedIn);
		expect(liff.isLoggedIn()).toBe(loggedIn);
		expect(liff.getContext().userId).toBe(state.userId);
		expect(liff.getIDToken()).toBe(state.token);
		liff.closeWindow();
		expect(liff.closed).toBe(true);
	}
});
it("signs the exact POST bytes for checks, batches, altered layouts and redeliveries", async () => {
	const { line } = mock().control;
	const received: { raw: Buffer; signature: string | undefined }[] = [];
	const server = createServer(async (req, res) => {
		received.push({
			raw: await buffer(req),
			signature: req.headers["x-line-signature"] as string | undefined,
		});
		res.end();
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	try {
		const address = server.address();
		if (!address || typeof address === "string") throw Error();
		const url = `http://127.0.0.1:${address.port}`;
		await expect(line.signedDelivery([], { url, channelId: "missing" })).rejects.toThrow("channel");
		const source = { type: "user", userId: `U${"4".repeat(32)}` };
		const batch = [
			{ source, message: { type: "text", id: "122", text: "測試", quoteToken: "quote-122" } },
			{
				source,
				message: {
					type: "image",
					id: "123",
					quoteToken: "quote-123",
					contentProvider: { type: "line" },
				},
			},
		];
		const first = await line.signedDelivery(batch, { url, pretty: true, eventsFirst: true });
		expect(first.events[0]?.webhookEventId).toMatch(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/);
		expect(first.events[0]?.deliveryContext.isRedelivery).toBe(false);
		expect(first.body).toMatch(/^\{\n {2}"events"/);
		const again = await line.signedDelivery(first.events, { url, redelivery: true });
		expect(again.events[0]?.webhookEventId).toBe(first.events[0]?.webhookEventId);
		expect(again.events[0]?.deliveryContext.isRedelivery).toBe(true);
		expect(again.events[0]?.replyToken).toBe(first.events[0]?.replyToken);
		for (const signature of [undefined, "missing", "wrong", "tamper"] as const)
			await line.signedDelivery([], { url, ...(signature && { signature }) });
		expect(received).toHaveLength(6);
		expect(received[5]?.raw.toString()).toBe(`${received[2]?.raw.toString()} `);
		expect(received[0]?.raw.toString()).toBe(first.body);
		expect(received[2]?.raw.toString()).toBe(
			JSON.stringify({ destination: line.state.bot.userId, events: [] }),
		);
		for (const [index, { raw, signature }] of received.entries()) {
			const expected = createHmac("sha256", Buffer.from(secret)).update(raw).digest("base64");
			if (index < 3) expect(signature).toBe(expected);
			else if (index === 3) expect(signature).toBeUndefined();
			else {
				expect(signature).toBeTruthy();
				expect(signature).not.toBe(expected);
			}
		}
	} finally {
		server.closeAllConnections();
		server.close();
	}
});

it("checks the emulator POST independently using Web Crypto on captured UTF-8 bytes", async () => {
	const { line } = mock().control;
	const received: {
		method: string | undefined;
		contentType: string | undefined;
		signature: string | undefined;
		bytes: Buffer;
	}[] = [];
	const server = createServer(async (req, res) => {
		received.push({
			method: req.method,
			contentType: req.headers["content-type"],
			signature: req.headers["x-line-signature"] as string | undefined,
			bytes: await buffer(req),
		});
		res.end();
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	try {
		const address = server.address();
		if (!address || typeof address === "string") throw Error("missing address");
		const url = `http://127.0.0.1:${address.port}`;
		const one = await line.signedDelivery(
			[
				{
					source: { type: "user", userId: `U${"4".repeat(32)}` },
					message: { id: "12345", type: "text", text: "名片\n🥭", quoteToken: "example" },
				},
			],
			{ url, pretty: true, eventsFirst: true },
		);
		line.now += 100;
		const two = await line.signedDelivery(one.events, { url, redelivery: true });
		expect(two.events).toEqual(
			one.events.map((e) => ({ ...e, deliveryContext: { isRedelivery: true } })),
		);
		expect(received).toHaveLength(2);
		const key = await crypto.subtle.importKey(
			"raw",
			new TextEncoder().encode(secret),
			{ name: "HMAC", hash: "SHA-256" },
			false,
			["sign"],
		);
		for (const row of received) {
			expect(row.method).toBe("POST");
			expect(row.contentType).toBe("application/json");
			const mac = await crypto.subtle.sign("HMAC", key, new Uint8Array(row.bytes));
			expect(row.signature).toBe(Buffer.from(mac).toString("base64"));
			expect(JSON.parse(row.bytes.toString())).toMatchObject({
				destination: line.state.bot.userId,
				events: [{ type: "message", mode: "active", message: { text: "名片\n🥭" } }],
			});
		}
	} finally {
		server.closeAllConnections();
		server.close();
	}
});

it("validates user and menu IDs and keeps personal links independent of the default", async () => {
	const state = mock().control.line.state;
	const user = `U${"1".repeat(32)}`,
		other = `U${"2".repeat(32)}`;
	const path = `user/${user}/richmenu`;
	const id = String((await check(await call("richmenu", "POST", menu))).richMenuId);
	const post = (menuId: string) => call(`${path}/${menuId}`, "POST");
	for (const method of ["GET", "DELETE", "POST"]) {
		const suffix = method === "POST" ? `/${id}` : "";
		for (const bad of [user.slice(1), `${user}1`, user.replace("1", "g")])
			await check(await call(`user/${bad}/richmenu${suffix}`, method), 400);
		await check(await call(path + suffix, method), 404);
	}
	state.users.set(user, {});
	state.users.set(other, {});
	for (const bad of [id.slice(1), `${id}0`, `${id.slice(0, -1)}g`])
		await check(await post(bad), 400);
	await check(await post(`richmenu-${"a".repeat(32)}`), 404);
	await check(await post(id), 400);
	await check(await call(`richmenu/${id}/content`, "POST", await picture(800, 250), "image/png"));
	await check(await call(`user/all/richmenu/${id}`, "POST"));
	await check(await call(path), 404);
	await check(await post(id));
	await check(await call(path, "PUT"), 404);
	expect(await check(await call(path))).toEqual({ richMenuId: id });
	await check(await call(`user/${other}/richmenu`), 404);
	await check(await call(path, "DELETE"));
	await check(await call(path), 404);
	await check(await call(path, "DELETE"), 404);
	expect(state.defaultMenu).toBe(id);
	await check(await post(id));
	await check(await call(`richmenu/${id}`, "DELETE"));
	expect(state.userMenus.size).toBe(0);
});

it("requires JSON media types on menu, reply and webhook endpoints and allows parameters", async () => {
	for (const [path, method, body] of [
		["richmenu", "POST", menu],
		["richmenu/validate", "POST", menu],
		["channel/webhook/test", "POST", { endpoint: "https://example.org" }],
		["channel/webhook/endpoint", "PUT", { endpoint: "https://example.org" }],
		[
			"message/reply",
			"POST",
			{
				replyToken: mock().control.line.issueReplyToken(),
				messages: [{ type: "text", text: "Hi" }],
			},
		],
	] as const) {
		for (const type of ["text/plain", "application/jsonp", ""])
			expect(await check(await call(path, method, body, type), 400)).toHaveProperty(
				"details.0.property",
				"content-type",
			);
		await check(await call(path, method, body, "Application/JSON ; charset=UTF-8"));
	}
	expect(mock().control.line.state.menus.size).toBe(1);
});
it("scopes menus, uploads, defaults and personal assignments to the channel that issued the token", async () => {
	const user = `U${"1".repeat(32)}`,
		personal = `user/${user}/richmenu`,
		all = "user/all/richmenu";
	mock().control.line.state.users.set(user, {});
	async function install() {
		const { richMenuId: id } = await check(await call("richmenu", "POST", menu));
		await check(await call(`richmenu/${id}/content`, "POST", await picture(800, 250), "image/png"));
		await check(await call(`${personal}/${id}`, "POST"));
		await check(await call(`${all}/${id}`, "POST"));
		return id;
	}
	const first = bearer;
	const id = await install();
	lineChannel(mock(), "8888", "other-channel-secret");
	bearer = String(
		(await check(await token("other-channel-secret", "client_credentials", "8888"))).access_token,
	);
	for (const path of [personal, all, `richmenu/${id}`]) await check(await call(path), 404);
	await check(await call(`richmenu/${id}`, "DELETE"), 404);
	await check(
		await call(`richmenu/${id}/content`, "POST", await picture(800, 250), "image/png"),
		404,
	);
	await check(await call(`${personal}/${id}`, "POST"), 404);
	expect(await check(await call("richmenu/list"))).toEqual({ richmenus: [] });
	const second = await install();
	expect(await check(await call(personal))).toEqual({ richMenuId: second });
	bearer = first;
	for (const path of [personal, all])
		expect(await check(await call(path))).toEqual({ richMenuId: id });
	expect(mock().control.line.state.images.size).toBe(1);
	await check(await call(`richmenu/${second}`), 404);
	// Removing the first registration must not reassign its fixture to a later channel.
	mock().control.line.state.channels.clear();
	lineChannel(mock(), "9999", "third-secret");
	bearer = String(
		(await check(await token("third-secret", "client_credentials", "9999"))).access_token,
	);
	expect(await check(await call("richmenu/list"))).toEqual({ richmenus: [] });
	mock().control.reset();
	lineChannel(mock(), "8888", "other-channel-secret");
	bearer = String(
		(await check(await token("other-channel-secret", "client_credentials", "8888"))).access_token,
	);
	expect(await check(await call("richmenu/list"))).toEqual({ richmenus: [] });
	await check(await call("richmenu", "POST", menu));
	expect(mock().control.line.state.menus.size).toBe(1);
});
