import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import { jsonTextSchema } from "../../shared/api.ts";
import { AppError, badRequest } from "../../shared/errors.ts";
import { googleClientSchema } from "../../shared/google.ts";
import { deleteAuthSecret, readAuthSecret, writeAuthSecret } from "../auth/secrets-store.ts";
import { hashToken } from "../auth/sessions.ts";
import type { AppContext } from "../context.ts";
import type { Queryable } from "../db/schema.ts";
import { writeTransaction } from "../db/util.ts";
import { readSetting, writeSetting } from "../domain/settings.ts";
import { decryptSecret, encryptSecret } from "../secrets.ts";
import { endpoints, googleRequest, malformed } from "./transport.ts";

const pendingSchema = z.object({
	stateHash: z.string(),
	session: z.string(),
	expires: z.number(),
	verifier: z.string(),
	clientEncrypted: z.string(),
});
const random = () => randomBytes(32).toString("base64url");
export function redirectUri(ctx: AppContext) {
	return ctx.config.publicUrl ? `${ctx.config.publicUrl}/api/google/callback` : null;
}
function requiredUri(ctx: AppContext) {
	const uri = redirectUri(ctx);
	if (!uri)
		throw new AppError(
			"not_configured",
			"Set MYNETWORK_PUBLIC_URL so Google can return to this installation.",
		);
	return uri;
}
function client(ctx: AppContext, encrypted: string) {
	const value = googleClientSchema.parse(JSON.parse(decryptSecret(ctx.masterKey, encrypted)));
	return { client_id: value.clientId, client_secret: value.clientSecret };
}

export async function startGoogle(
	ctx: AppContext,
	session: string,
	input: z.infer<typeof googleClientSchema> | null,
) {
	requiredUri(ctx);
	const current = await readSetting(ctx.db, "googleAuth");
	if (current.refreshEncrypted)
		throw new AppError("conflict", "Disconnect Google before changing accounts.");
	const clientEncrypted = input
		? encryptSecret(ctx.masterKey, JSON.stringify(input))
		: current.clientEncrypted;
	if (!clientEncrypted) throw badRequest("Enter the Google OAuth client ID and secret.");
	const state = random();
	await writeAuthSecret(
		ctx.db,
		"google_state",
		pendingSchema.parse({
			stateHash: hashToken(state),
			session,
			expires: ctx.now().getTime() + 600000,
			verifier: encryptSecret(ctx.masterKey, random()),
			clientEncrypted,
		}),
		ctx.now().toISOString(),
	);
	return { url: `/api/google/authorize?state=${state}` };
}

async function pending(ctx: AppContext, session: string, state: string) {
	const saved = await readAuthSecret(ctx.db, "google_state", pendingSchema);
	if (
		!saved ||
		saved.session !== session ||
		saved.stateHash !== hashToken(state) ||
		saved.expires <= ctx.now().getTime()
	)
		throw badRequest("Invalid or expired Google authorization.");
	return saved;
}
export async function authorizeGoogle(ctx: AppContext, session: string, state: string) {
	const auth = await pending(ctx, session, state);
	const params = new URLSearchParams({
		client_id: client(ctx, auth.clientEncrypted).client_id,
		redirect_uri: requiredUri(ctx),
		response_type: "code",
		access_type: "offline",
		prompt: "consent",
		scope: "openid email https://www.googleapis.com/auth/contacts",
		state,
		code_challenge_method: "S256",
		code_challenge: createHash("sha256")
			.update(decryptSecret(ctx.masterKey, auth.verifier))
			.digest("base64url"),
	});
	return `${endpoints(ctx).authorize}?${params}`;
}

function token(
	ctx: AppContext,
	encrypted: string,
	params: Record<string, string>,
	signal?: AbortSignal,
) {
	const credentials = client(ctx, encrypted);
	return googleRequest(
		endpoints(ctx).token,
		{ method: "POST", body: new URLSearchParams({ ...credentials, ...params }) },
		[credentials.client_secret, ...Object.values(params)],
		signal,
	);
}
// Only decode ID tokens received directly from the authenticated token exchange.
const claims = jsonTextSchema.pipe(z.object({ email: z.email(), email_verified: z.literal(true) }));
function verifiedEmail(token: unknown) {
	const parts = typeof token === "string" ? token.split(".") : [];
	if (parts.length === 3 && parts[1]) {
		const parsed = claims.safeParse(Buffer.from(parts[1], "base64url").toString("utf8"));
		if (parsed.success) return parsed.data.email.toLowerCase();
	}
	return null;
}

async function revoke(ctx: AppContext, token: string) {
	await googleRequest(
		endpoints(ctx).revoke,
		{ method: "POST", body: new URLSearchParams({ token }) },
		[token],
	);
}

export async function finishGoogle(ctx: AppContext, session: string, state: string, code: string) {
	const auth = await pending(ctx, session, state);
	// Compare and delete before the exchange. Only one concurrent callback can win.
	const consumed = await ctx.db
		.deleteFrom("auth_secret")
		.where("key", "=", "google_state")
		.where("value_json", "=", JSON.stringify(auth))
		.executeTakeFirst();
	if (!consumed.numDeletedRows || !code)
		throw badRequest("Google authorization cancelled or already used.");
	const result = await token(ctx, auth.clientEncrypted, {
		grant_type: "authorization_code",
		code,
		code_verifier: decryptSecret(ctx.masterKey, auth.verifier),
		redirect_uri: requiredUri(ctx),
	});
	const email = verifiedEmail(result.id_token);
	if (!email) {
		if (typeof result.refresh_token === "string" && result.refresh_token)
			await revoke(ctx, result.refresh_token).catch(() => undefined);
		throw new AppError(
			"not_configured",
			"Add the email scope under Data Access, then connect Google again.",
			{ details: { reason: "google_email" } },
		);
	}
	if (typeof result.refresh_token !== "string" || !result.refresh_token) malformed();
	const refreshEncrypted = encryptSecret(ctx.masterKey, result.refresh_token);
	await writeTransaction(ctx.db, async (tx) => {
		await tx.deleteFrom("google_import").where("email", "!=", email).execute();
		await writeSetting(tx, ctx.now().toISOString(), "googleAuth", {
			clientEncrypted: auth.clientEncrypted,
			refreshEncrypted,
			email,
			reconnect: false,
		});
	});
}

// The link owner survives credential loss, including a restore under a different master key.
export async function googleAccount(db: Queryable) {
	const [auth, run, link] = await Promise.all([
		readSetting(db, "googleAuth"),
		readSetting(db, "googleRun"),
		db.selectFrom("google_link").select("person_id").limit(1).executeTakeFirst(),
	]);
	const hasLinks = !!link || run.pending > 0 || !!run.syncToken;
	const linkEmail = hasLinks ? run.linkEmail : null;
	const email = auth.refreshEncrypted ? auth.email : null;
	const accountMismatch = !!email && hasLinks && email !== linkEmail;
	return { auth, run, email, linkEmail, accountMismatch };
}

export function requireGoogleAccount(state: { email: string | null; accountMismatch: boolean }) {
	if (!state.email) throw new AppError("not_configured", "Connect Google Contacts first.");
	if (state.accountMismatch)
		throw new AppError(
			"conflict",
			"Reconnect the original Google account or start over in Settings.",
		);
	return state.email;
}

export async function refreshGoogle(ctx: AppContext, signal?: AbortSignal) {
	const account = await googleAccount(ctx.db);
	requireGoogleAccount(account);
	const { auth } = account;
	if (!auth.refreshEncrypted || !auth.clientEncrypted)
		throw new AppError("not_configured", "Connect Google Contacts first.");
	try {
		const result = await token(
			ctx,
			auth.clientEncrypted,
			{
				grant_type: "refresh_token",
				refresh_token: decryptSecret(ctx.masterKey, auth.refreshEncrypted),
			},
			signal,
		);
		if (typeof result.access_token !== "string" || !result.access_token) malformed();
		return result.access_token;
	} catch (error) {
		if (error instanceof AppError && error.details?.upstreamCode === "invalid_grant") {
			await writeTransaction(ctx.db, async (tx) => {
				const current = await readSetting(tx, "googleAuth");
				if (current.refreshEncrypted !== auth.refreshEncrypted) return;
				await tx.deleteFrom("google_import").execute();
				await writeSetting(tx, ctx.now().toISOString(), "googleAuth", {
					...auth,
					refreshEncrypted: null,
					email: null,
					reconnect: true,
				});
			});
			throw new AppError("not_configured", "Reconnect Google Contacts.");
		}
		throw error;
	}
}

export async function disconnectGoogle(ctx: AppContext) {
	const auth = await readSetting(ctx.db, "googleAuth");
	await ctx.db.transaction().execute(async (tx) => {
		await deleteAuthSecret(tx, "google_state");
		await tx.deleteFrom("google_import").execute();
		await writeSetting(tx, ctx.now().toISOString(), "googleAuth", {
			...auth,
			refreshEncrypted: null,
			email: null,
			reconnect: false,
		});
		const options = await readSetting(tx, "googleOptions");
		await writeSetting(tx, ctx.now().toISOString(), "googleOptions", { ...options, daily: false });
	});
	if (auth.refreshEncrypted) {
		try {
			await revoke(ctx, decryptSecret(ctx.masterKey, auth.refreshEncrypted));
		} catch {
			return { revoked: false };
		}
	}
	return { revoked: true };
}
