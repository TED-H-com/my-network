import {
	CARD_FILTERS,
	type LoginRequest,
	PEOPLE_SORTS,
	reviewQuerySchema,
	type SessionState,
	type SetupRequest,
	sessionStateSchema,
} from "../../shared/api.ts";
import { isId } from "../../shared/ids.ts";
import { liffKey, liffLoginUrl, liffNoticeSchema } from "../../shared/line.ts";
import { advanceSession, jsonBody, request, requestNoContent } from "./client.ts";

async function signIn(path: string, input: SetupRequest | LoginRequest): Promise<SessionState> {
	const state = await request(path, sessionStateSchema, jsonBody("POST", input));
	if (state.authenticated) advanceSession();
	return state;
}

/** Sign-in state, first-run setup and signing out. */
export const sessionApi = {
	get(): Promise<SessionState> {
		return request("/api/session", sessionStateSchema);
	},
	setup(input: SetupRequest): Promise<SessionState> {
		return signIn("/api/setup", input);
	},
	login(input: LoginRequest): Promise<SessionState> {
		return signIn("/api/login", input);
	},
	logout(): Promise<void> {
		return requestNoContent("/api/logout", { method: "POST" });
	},
};

export function liffNotice(search: string) {
	return liffNoticeSchema.safeParse(new URLSearchParams(search).get("notice")).data;
}

/** Where the app should send the browser, given the sign-in state and the address it is at. */
export function gateRedirect(
	state: Pick<SessionState, "authenticated" | "setupRequired">,
	path: string,
	search: string,
): string | null {
	const onSetup = path === "/setup";
	const onLogin = path === "/login";
	const notice = onLogin && liffNotice(search);
	const target = new URLSearchParams(search).get("next");
	const key = liffKey(target);
	const next = notice ? `/${key}` : safeNext(target);
	if (state.authenticated) return onSetup || onLogin ? (next ?? "/") : null;
	if (state.setupRequired) return onSetup ? null : "/setup";
	// Clean old bookmarks and history entries as well as redirects we generate ourselves.
	const back = onLogin ? next : safeNext(path + search);
	if (notice) {
		const login = liffLoginUrl(key, notice);
		return path + search === login ? null : login;
	}
	const login = !back || back === "/" ? "/login" : `/login?next=${encodeURIComponent(back)}`;
	return path + search === login ? null : login;
}

const sections = new Set([
	"regionTitle",
	"ai",
	"google",
	"face",
	"tokens",
	"devices",
	"pass",
	"calendar",
	"storage",
]);

/** Allow navigation choices only. Even an allowed name can be supplied with arbitrary text. */
function keepParameter(path: string, key: string, value: string): boolean {
	switch (key) {
		case "section":
			return sections.has(value);
		case "panel":
			return value === "usage";
		case "kind":
			return reviewQuerySchema.shape.kind.safeParse(value).success;
		case "status":
			return (
				(path === "/cards" || path.startsWith("/cards/")) &&
				CARD_FILTERS.some((status) => status === value)
			);
		case "sort":
			return PEOPLE_SORTS.some((sort) => sort === value);
		case "self":
			return ["1", "exclude", "include", "only"].includes(value);
		case "id":
		case "mergedRole":
		case "mergeId":
		case "mergeOrg":
			return isId(value);
		default:
			return false;
	}
}

/** Filter both before writing a login URL and before following a supplied return address. */
export function safeNext(next: string | null): string | null {
	if (!next?.startsWith("/") || next.startsWith("//") || next.includes("\\")) return null;
	const url = new URL(`https://app.invalid${next}`);
	const path = url.pathname;
	if (path.startsWith("//") || path.startsWith("/login") || path.startsWith("/setup")) return null;
	const params = new URLSearchParams();
	for (const [key, value] of url.searchParams) {
		if (keepParameter(path, key, value)) params.set(key, value);
	}
	return params.size ? `${path}?${params}` : path;
}
