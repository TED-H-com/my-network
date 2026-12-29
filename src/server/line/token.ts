import { createHash } from "node:crypto";
import { z } from "zod";
import { AppError } from "../../shared/errors.ts";
import type { AppConfig } from "../config.ts";
import { lineRequest } from "./transport.ts";

export interface Credentials {
	channelId: string;
	channelSecret: string;
}
const tokenSchema = z.object({
	token_type: z.literal("Bearer"),
	access_token: z.string().min(1),
	expires_in: z.int().positive(),
});
interface Entry {
	key: string;
	expires: number;
	pending: Promise<string>;
}
// The context holds this cache, so the cache names what it reads from the runtime
// and does not import the context type.
interface Runtime {
	config: AppConfig;
	now(): Date;
}

// Each runtime has one configured channel. Replacing its slot also detaches
// any pending issuance. Late results can only update their own entry.
export class LineTokens {
	private entry: Entry | undefined;
	clear() {
		this.entry = undefined;
	}
	private get(ctx: Runtime, { channelId, channelSecret }: Credentials) {
		const key = `${channelId}:${createHash("sha256").update(channelSecret).digest("hex")}`;
		const now = ctx.now().getTime();
		if (this.entry?.key === key && now < this.entry.expires) return this.entry;
		const body = new URLSearchParams({
			grant_type: "client_credentials",
			client_id: channelId,
			client_secret: channelSecret,
		});
		const entry: Entry = {
			key,
			expires: Infinity,
			pending: lineRequest(ctx, "/oauth2/v3/token", { method: "POST", body }, tokenSchema)
				.then((token) => {
					entry.expires = now + (token.expires_in - 30) * 1000;
					return token.access_token;
				})
				.catch((error: unknown) => {
					if (this.entry === entry) this.clear();
					throw error;
				}),
		};
		this.entry = entry;
		return entry;
	}
	async authorized<T>(
		ctx: Runtime,
		credentials: Credentials,
		call: (token: string) => Promise<T>,
	): Promise<T> {
		let entry = this.get(ctx, credentials);
		for (let attempt = 0; ; attempt++) {
			const token = await entry.pending;
			try {
				return await call(token);
			} catch (error) {
				if (!(error instanceof AppError) || error.details?.status !== 401) throw error;
				// A concurrent 401 may already have started the replacement.
				if (this.entry === entry) this.clear();
				else if (this.entry?.key !== entry.key) throw error;
				if (attempt === 1) throw error;
				entry = this.get(ctx, credentials);
			}
		}
	}
}
