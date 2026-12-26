import {
	type LoginRequest,
	type SessionState,
	type SetupRequest,
	sessionStateSchema,
} from "../../shared/api.ts";
import { jsonBody, request, requestNoContent } from "./client.ts";

/** Sign-in state, first-run setup and signing out. */
export const sessionApi = {
	get(): Promise<SessionState> {
		return request("/api/session", sessionStateSchema);
	},
	setup(input: SetupRequest): Promise<SessionState> {
		return request("/api/setup", sessionStateSchema, jsonBody("POST", input));
	},
	login(input: LoginRequest): Promise<SessionState> {
		return request("/api/login", sessionStateSchema, jsonBody("POST", input));
	},
	logout(): Promise<void> {
		return requestNoContent("/api/logout", { method: "POST" });
	},
};

/** Where the app should send the browser, given the sign-in state and the address it is at. */
export function gateRedirect(
	state: Pick<SessionState, "authenticated" | "setupRequired">,
	path: string,
	search: string,
): string | null {
	const onSetup = path === "/setup";
	const onLogin = path === "/login";
	if (state.authenticated) {
		if (!onSetup && !onLogin) return null;
		return safeNext(new URLSearchParams(search).get("next")) ?? "/";
	}
	if (state.setupRequired) return onSetup ? null : "/setup";
	if (onLogin) return null;
	const back = `${path}${search}`;
	return back === "/" || onSetup ? "/login" : `/login?next=${encodeURIComponent(back)}`;
}

/** A `next` address is followed only when it stays inside the app. */
export function safeNext(next: string | null): string | null {
	if (next === null || !next.startsWith("/") || next.startsWith("//")) return null;
	if (next.startsWith("/login") || next.startsWith("/setup")) return null;
	return next;
}
