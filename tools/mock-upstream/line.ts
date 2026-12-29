import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { gzipSync } from "node:zlib";
import sharp from "sharp";
import { z } from "zod";
import type { MockStep } from "./steps.ts";

interface Content {
	bytes: Buffer;
	contentType: string;
	expiresAt?: number;
	bodyDelayMs?: number;
	/** A valid compressed response can expand far beyond its wire Content-Length. */
	gzip?: boolean;
}
interface LineReply {
	status: number;
	body: unknown;
	binary?: Content;
}
const ok = (body: unknown = {}): LineReply => ({ status: 200, body });
const failure = (status: number, message: string): LineReply => ({ status, body: { message } });
const invalid = (property: string): LineReply => ({
	status: 400,
	body: { message: "Invalid request", details: [{ property, message: "Invalid value" }] },
});
const oauthError = (error_description: string): LineReply => ({
	status: 400,
	body: { error: "invalid_request", error_description },
});

const actionData = z.string().max(300);
const menuAction = z.discriminatedUnion("type", [
	z.looseObject({ type: z.literal("uri"), uri: z.string().url().max(10000) }),
	z.looseObject({ type: z.literal("postback"), data: actionData }),
	z.looseObject({ type: z.literal("message"), text: z.string().min(1) }),
	z.looseObject({
		type: z.literal("datetimepicker"),
		data: actionData,
		mode: z.enum(["date", "time", "datetime"]),
	}),
	z.looseObject({
		type: z.literal("richmenuswitch"),
		data: actionData,
		richMenuAliasId: z.string().min(1).max(32),
	}),
	z.looseObject({ type: z.literal("clipboard"), clipboardText: z.string().min(1).max(1000) }),
]);

const menuSchema = z
	.object({
		size: z.object({ width: z.int().min(800).max(2500), height: z.int().min(250) }),
		selected: z.boolean(),
		name: z.string().min(1).max(300),
		chatBarText: z.string().min(1).max(14),
		areas: z
			.array(
				z.object({
					bounds: z.object({
						x: z.int().nonnegative(),
						y: z.int().nonnegative(),
						width: z.int().positive(),
						height: z.int().positive(),
					}),
					action: menuAction,
				}),
			)
			.min(1)
			.max(20),
	})
	.refine(
		({ size, areas }) =>
			size.width / size.height >= 1.45 &&
			areas.every(({ bounds: b }) => b.x + b.width <= size.width && b.y + b.height <= size.height),
	);
type Menu = z.infer<typeof menuSchema> & { richMenuId: string };

const webhook = z.string().url().max(500);
const replySchema = z.object({
	replyToken: z.string(),
	messages: z
		.array(z.looseObject({ type: z.string() }))
		.min(1)
		.max(5),
});
type EventInput = Record<string, unknown> & {
	replyToken?: string | undefined;
	webhookEventId?: string;
};
interface DeliveryOptions {
	url: string;
	channelId?: string;
	signature?: "wrong" | "missing" | "tamper";
	redelivery?: boolean;
	pretty?: boolean;
	eventsFirst?: boolean;
}

function menuState() {
	return {
		menus: new Map<string, Menu>(),
		userMenus: new Map<string, string>(),
		defaultMenu: null as string | null,
		images: new Map<string, Content & { width: number; height: number }>(),
	};
}

function initialState() {
	return {
		channels: new Map<string, string>(),
		bot: {
			userId: `U${"a".repeat(32)}`,
			basicId: "@example",
			displayName: "Example Cards",
			chatMode: "bot",
			markAsReadMode: "auto",
		} as {
			userId: string;
			basicId: string;
			displayName: string;
			chatMode: string;
			markAsReadMode: string;
			pictureUrl?: string;
		},
		users: new Map<string, { name?: string; picture?: string; email?: string }>(),
		contents: new Map<string, Content>(),
		webhook: { endpoint: "", active: false },
		replies: [] as z.infer<typeof replySchema>[],
		...menuState(),
		liff: {
			ids: new Set<string>(),
			inClient: false,
			loggedIn: false,
			userId: null as string | null,
			token: null as string | null,
		},
	};
}

function sdk(state: ReturnType<typeof initialState>["liff"]) {
	return `// Test stand-in only. This is not LINE's SDK.
(() => {
 const state = ${JSON.stringify({ ...state, ids: [...state.ids] })};
 window.liff = {
   async init({liffId}) {
     if (!state.ids.includes(liffId)) throw new Error("Unknown LIFF ID");
     const query = new URLSearchParams(window.location.search);
     const suffix = query.get("liff.state");
     if (window.location.pathname === "/line" && ["/capture", "/cards", "/people"].includes(suffix)) {
       window.location.replace("/line" + suffix);
       // Only the newly loaded document can finish initialization.
       return new Promise(() => {});
     }
     if (query.get("code") === "mock-callback") state.loggedIn = true;
   },
   login({redirectUri}) {
     window.liff.loginRedirect = redirectUri;
     window.location.replace(redirectUri + "?code=mock-callback");
   },
   isInClient: () => state.inClient,
   isLoggedIn: () => state.loggedIn,
   getIDToken: () => state.token,
   getContext: () => ({type:state.inClient ? "utou" : "external", userId:state.userId}),
   closeWindow: () => { window.liff.closed = true; }
 };
})();`;
}

type IdClaims = {
	iss: string;
	sub: string;
	aud: string;
	exp: number;
	iat: number;
	nonce?: string;
	amr: string[];
};

/** Test-side state only. All times other than the claims' NumericDates are milliseconds. */
export class LineMock {
	state = initialState();
	now = Date.now();
	private access = new Map<string, { channel: string; expires: number }>();
	private primaryChannel: string | undefined;
	private byChannel = new Map<string, ReturnType<typeof menuState>>();
	private menus(channel: string) {
		let menus = this.byChannel.get(channel);
		if (!menus) {
			// Keep the first configured channel directly accessible to single-channel fixtures.
			this.primaryChannel ??= this.state.channels.keys().next().value;
			menus = channel === this.primaryChannel ? this.state : menuState();
			this.byChannel.set(channel, menus);
		}
		return menus;
	}
	private ids = new Map<string, IdClaims>();
	private replyTokens = new Map<string, number>();
	reset() {
		this.state = initialState();
		this.now = Date.now();
		this.access.clear();
		this.primaryChannel = undefined;
		this.byChannel.clear();
		this.ids.clear();
		this.replyTokens.clear();
	}
	issueIdToken(
		channelId: string,
		userId: string,
		nonce?: string,
		expiresAt = this.now + 3_600_000,
	) {
		const token = randomUUID();
		this.ids.set(token, {
			iss: "https://access.line.me",
			sub: userId,
			aud: channelId,
			exp: Math.floor(expiresAt / 1000),
			iat: Math.floor(this.now / 1000),
			...(nonce !== undefined && { nonce }),
			amr: ["lineautologin"],
			...this.state.users.get(userId),
		});
		return token;
	}
	issueReplyToken(token: string = randomUUID()) {
		this.replyTokens.set(token, this.now + 60_000);
		return token;
	}
	async signedDelivery(events: EventInput[], options: DeliveryOptions) {
		const channelId = options.channelId ?? this.state.channels.keys().next().value;
		const secret = channelId && this.state.channels.get(channelId);
		if (!secret) throw new Error("Configure a mock channel first");
		const batch = events.map((event) => ({
			type: "message",
			timestamp: this.now,
			mode: "active",
			...event,
			webhookEventId: event.webhookEventId ?? `01${randomBytes(12).toString("hex").toUpperCase()}`,
			deliveryContext: { isRedelivery: !!options.redelivery },
			replyToken: options.redelivery ? event.replyToken : this.issueReplyToken(event.replyToken),
		}));
		const destination = this.state.bot.userId;
		let body = JSON.stringify(
			options.eventsFirst ? { events: batch, destination } : { destination, events: batch },
			null,
			options.pretty ? 2 : 0,
		);
		const signature = createHmac("sha256", options.signature === "wrong" ? `${secret}!` : secret)
			.update(body)
			.digest("base64");
		if (options.signature === "tamper") body += " ";
		const response = await fetch(options.url, {
			method: "POST",
			redirect: "error",
			headers: {
				"content-type": "application/json",
				...(options.signature !== "missing" && { "x-line-signature": signature }),
			},
			body,
		});
		return { body, events: batch, response };
	}
	private oauth(path: string, form: URLSearchParams): LineReply {
		const client = form.get("client_id") ?? "";
		if (path === "/oauth2/v3/token") {
			if (
				form.get("grant_type") !== "client_credentials" ||
				this.state.channels.get(client) !== form.get("client_secret")
			)
				return oauthError("Invalid client credentials");
			const access_token = randomUUID();
			this.access.set(access_token, { channel: client, expires: this.now + 900_000 });
			return ok({ token_type: "Bearer", access_token, expires_in: 900 });
		}
		const claims = this.ids.get(form.get("id_token") ?? "");
		if (!claims) return oauthError("Invalid IdToken.");
		if (claims.exp * 1000 <= this.now) return oauthError("IdToken expired.");
		if (claims.aud !== client) return oauthError("Invalid IdToken Audience.");
		if (form.has("nonce") && claims.nonce !== form.get("nonce"))
			return oauthError("Invalid IdToken Nonce.");
		if (form.has("user_id") && claims.sub !== form.get("user_id"))
			return oauthError("Invalid IdToken Subject.");
		return ok(claims);
	}
	private async upload(
		store: ReturnType<typeof menuState>,
		menu: Menu,
		bytes: Buffer,
		contentType: string,
	): Promise<LineReply> {
		if (bytes.length > 1024 * 1024) return invalid("image");
		try {
			const image = sharp(bytes, { limitInputPixels: 2500 * 1725 });
			const { width, height, format } = await image.metadata();
			if (
				(format !== "png" && format !== "jpeg") ||
				contentType !== `image/${format}` ||
				width !== menu.size.width ||
				height !== menu.size.height
			)
				return invalid("image");
			await image.raw().toBuffer();
			store.images.set(menu.richMenuId, { bytes, width, height, contentType });
			return ok();
		} catch {
			return invalid("image");
		}
	}
	async respond(
		path: string,
		method: string,
		authorization: string | undefined,
		contentType: string,
		raw: Buffer,
		step: MockStep,
	): Promise<LineReply> {
		const s = this.state;
		if (step.status && step.status >= 400)
			return { status: step.status, body: step.value ?? { message: "Scripted failure" } };
		if (step.body)
			return { ...ok(), binary: { contentType: "application/json", bytes: Buffer.from("{") } };
		if (step.value !== undefined) return ok(step.value);
		if (path === "/liff/edge/2/sdk.js" && method === "GET")
			return {
				...ok(),
				binary: { contentType: "application/javascript", bytes: Buffer.from(sdk(s.liff)) },
			};
		if (method === "POST" && ["/oauth2/v3/token", "/oauth2/v2.1/verify"].includes(path)) {
			if (!contentType.startsWith("application/x-www-form-urlencoded"))
				return oauthError("Invalid request.");
			return this.oauth(path, new URLSearchParams(raw.toString()));
		}
		const bearer = /^Bearer (.+)$/.exec(authorization ?? "")?.[1];
		const access = this.access.get(bearer ?? "");
		if (!access || access.expires <= this.now) return failure(401, "Authentication failed.");
		const store = this.menus(access.channel);
		const missing = failure(404, "Not found");
		const image = /^\/v2\/bot\/richmenu\/([^/]+)\/content$/.exec(path)?.[1];
		if (image && method === "POST") {
			const menu = store.menus.get(image);
			return menu ? this.upload(store, menu, raw, contentType) : missing;
		}
		const route = `${method} ${path}`;
		if (
			[
				"POST /v2/bot/richmenu",
				"POST /v2/bot/richmenu/validate",
				"POST /v2/bot/message/reply",
				"PUT /v2/bot/channel/webhook/endpoint",
				"POST /v2/bot/channel/webhook/test",
			].includes(route) &&
			contentType.split(";", 1)[0]?.trim().toLowerCase() !== "application/json"
		)
			return invalid("content-type");
		let body: unknown = {};
		if (raw.length) {
			try {
				body = JSON.parse(raw.toString());
			} catch {
				return invalid("body");
			}
		}
		if (route === "GET /v2/bot/info") return ok(s.bot);
		if (route === "GET /v2/bot/channel/webhook/endpoint") return ok(s.webhook);
		if (route === "PUT /v2/bot/channel/webhook/endpoint") {
			const result = z.object({ endpoint: webhook }).safeParse(body);
			if (!result.success) return invalid("endpoint");
			s.webhook.endpoint = result.data.endpoint;
			return ok();
		}
		if (route === "POST /v2/bot/channel/webhook/test") {
			const result = z.object({ endpoint: webhook.optional() }).safeParse(body);
			if (!result.success || !(result.data.endpoint ?? s.webhook.endpoint))
				return invalid("endpoint");
			// Never dial a URL received from an API caller. Tests drive actual deliveries explicitly.
			return ok({
				success: true,
				timestamp: new Date(this.now).toISOString(),
				statusCode: 200,
				reason: "OK",
				detail: "OK",
			});
		}
		const message = /^\/v2\/bot\/message\/([^/]+)\/content$/.exec(path)?.[1];
		if (method === "GET" && message) {
			const binary = s.contents.get(message);
			return binary && (binary.expiresAt ?? Infinity) > this.now ? { ...ok(), binary } : missing;
		}
		if (route === "POST /v2/bot/message/reply") {
			const reply = replySchema.safeParse(body);
			if (!reply.success) return invalid("messages");
			const { replyToken, messages } = reply.data;
			if ((this.replyTokens.get(replyToken) ?? 0) <= this.now)
				return failure(400, "Invalid reply token");
			this.replyTokens.delete(replyToken);
			s.replies.push(reply.data);
			return ok({
				sentMessages: messages.map((_, index) => ({ id: String(s.replies.length * 10 + index) })),
			});
		}
		if (route === "POST /v2/bot/richmenu" || route === "POST /v2/bot/richmenu/validate") {
			const menu = menuSchema.safeParse(body);
			if (!menu.success) return invalid(menu.error.issues[0]?.path.join(".") || "richMenu");
			if (path.endsWith("/validate")) return ok();
			const richMenuId = `richmenu-${randomBytes(16).toString("hex")}`;
			store.menus.set(richMenuId, { ...menu.data, richMenuId });
			return ok({ richMenuId });
		}
		if (route === "GET /v2/bot/richmenu/list") return ok({ richmenus: [...store.menus.values()] });
		const id = /^\/v2\/bot\/richmenu\/([^/]+)$/.exec(path)?.[1];
		if (id && store.menus.has(id)) {
			if (method === "GET") return ok(store.menus.get(id));
			if (method === "DELETE") {
				store.menus.delete(id);
				store.images.delete(id);
				for (const [user, linked] of store.userMenus)
					if (linked === id) store.userMenus.delete(user);
				if (store.defaultMenu === id) store.defaultMenu = null;
				return ok();
			}
		}
		const set = /^POST \/v2\/bot\/user\/all\/richmenu\/([^/]+)$/.exec(route)?.[1];
		if (set && store.menus.has(set)) {
			if (!store.images.has(set)) return invalid("image");
			store.defaultMenu = set;
			return ok();
		}
		if (route === "GET /v2/bot/user/all/richmenu" && store.defaultMenu)
			return ok({ richMenuId: store.defaultMenu });
		if (route === "DELETE /v2/bot/user/all/richmenu") {
			store.defaultMenu = null;
			return ok();
		}
		const [, user, menu] = /^\/v2\/bot\/user\/([^/]+)\/richmenu(?:\/([^/]+))?$/.exec(path) ?? [];
		if (user && user !== "all") {
			if (!/^U[0-9a-f]{32}$/.test(user)) return invalid("userId");
			if (menu && !/^richmenu-[0-9a-f]{32}$/.test(menu)) return invalid("richMenuId");
			if (!s.users.has(user)) return missing;
			if (method === "POST" && menu) {
				if (!store.menus.has(menu)) return missing;
				if (!store.images.has(menu)) return invalid("image");
				store.userMenus.set(user, menu);
				return ok();
			}
			const richMenuId = store.userMenus.get(user);
			if (!menu && richMenuId) {
				if (method === "GET") return ok({ richMenuId });
				if (method === "DELETE") {
					store.userMenus.delete(user);
					return ok();
				}
			}
		}
		return missing;
	}
}

export function wireContent(content: Content) {
	return content.gzip ? gzipSync(content.bytes) : content.bytes;
}
