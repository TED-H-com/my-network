import { expect, it } from "vitest";
import { ERROR_CODES, HTTP_STATUS } from "../../shared/errors.ts";
import { type TranslationKey, translate } from "../i18n/index.tsx";
import { ApiError, errorFromResponse } from "./client.ts";
import { errorText, googleConnectMessages, googleMessages, storedErrorText } from "./errors.ts";

const diagnostic = "English server diagnostic";
const zh = translate.bind(null, "zh-TW");
const en = translate.bind(null, "en");

it.each([...ERROR_CODES, "network", "unexpected_reply"] as const)(
	"explains %s in both languages without server text",
	(code) => {
		const error =
			code === "network" || code === "unexpected_reply"
				? new ApiError(code, diagnostic, 0)
				: errorFromResponse(HTTP_STATUS[code], { error: { code, message: diagnostic } });
		expect(errorText(zh, error)).toMatch(/\p{Script=Han}/u);
		expect(errorText(en, error)).toMatch(/[a-z]/i);
		for (const t of [zh, en]) {
			const text = errorText(t, error);
			expect(text).not.toContain(diagnostic);
			expect(text).not.toMatch(/[{}]|^(errors|admin|common)\./);
		}
	},
);

it("uses actionable reasons in both languages, including stored background failures", () => {
	const keys: Record<string, TranslationKey> = {
		google_email: "admin.googleEmailScope",
		google_busy: "admin.googleBusy",
		client_key_reused: "people.creationConflict",
		capture_deleted: "capture.deleted",
		auth: "errors.serviceAuth",
		malformed: "errors.malformed",
		refused: "errors.refused",
		truncated: "errors.truncated",
		session_required: "errors.unauthorized",
		login_required: "errors.unauthorized",
		cross_site: "errors.crossSite",
		supabase_login: "auth.setupNotNeeded",
		setup_required: "errors.setupRequired",
		already_set_up: "errors.alreadySetUp",
		wrong_passphrase: "auth.wrongPassphrase",
		invalid_setup_code: "auth.wrongSetupCode",
		passphrase_too_long: "errors.passphraseTooLong",
		read_only_token: "errors.readOnly",
	};
	for (const t of [zh, en]) {
		for (const [reason, key] of Object.entries(keys)) {
			expect(errorText(t, new ApiError("conflict", diagnostic, 409, { reason })), reason).toBe(
				t(key),
			);
		}
		expect(
			errorText(
				t,
				new ApiError("bad_request", diagnostic, 400, {
					reason: "passphrase_too_short",
					minLength: 12,
				}),
			),
		).toBe(t("auth.passphraseTooShort", { min: 12 }));
		expect(
			errorText(t, new ApiError("bad_request", diagnostic, 400, { reason: "role_limit" })),
		).toContain("500");
		expect(errorText(t, new ApiError("conflict", diagnostic, 409, { cardChanged: true }))).toBe(
			t("cards.conflict"),
		);
		expect(errorText(t, new ApiError("not_configured", diagnostic, 409), googleMessages)).toBe(
			t("admin.googleReconnect"),
		);
		expect(errorText(t, new ApiError("bad_request", diagnostic, 400), googleConnectMessages)).toBe(
			t("admin.googleDenied"),
		);
		expect(storedErrorText(t, `upstream_failed/auth: ${diagnostic}`)).toBe(t("errors.serviceAuth"));
		expect(storedErrorText(t, `unknown_code: ${diagnostic}`)).toBe(t("errors.internal"));
		expect(storedErrorText(t, diagnostic)).toBe(t("errors.internal"));
		const missing = (details: Record<string, unknown>) =>
			errorText(t, new ApiError("not_configured", diagnostic, 409, details));
		expect(missing({ feature: "ask" })).toBe(t("people.unconfigured"));
		expect(missing({ feature: "tag_suggestions" })).toBe(t("errors.tagsManual"));
		expect(missing({ faceModels: "missing" })).toBe(t("overview.face.missing"));
		const overrides = { internal: "errors.tagSuggestions" } as const;
		expect(storedErrorText(t, diagnostic, overrides)).toBe(t("errors.tagSuggestions"));
		expect(storedErrorText(t, `quota_exceeded: ${diagnostic}`, overrides)).toBe(
			t("admin.quotaReached"),
		);
	}
});

it("gives every code its own text, never another code's or the generic one", () => {
	const keys = {
		bad_request: "errors.badRequest",
		unauthorized: "errors.unauthorized",
		forbidden: "errors.forbidden",
		not_found: "errors.notFound",
		conflict: "errors.conflict",
		payload_too_large: "errors.tooLarge",
		unsupported_media: "errors.unsupportedMedia",
		rate_limited: "errors.rateLimited",
		quota_exceeded: "admin.quotaReached",
		not_configured: "errors.notConfigured",
		upstream_failed: "errors.upstreamFailed",
		busy: "common.databaseBusy",
		upstream_timeout: "errors.upstreamTimeout",
		internal: "errors.internal",
		network: "errors.network",
		unexpected_reply: "errors.unexpectedReply",
	} as const satisfies Record<ApiError["code"], TranslationKey>;
	for (const t of [zh, en]) {
		const texts = new Set<string>();
		for (const code of Object.keys(keys) as (keyof typeof keys)[]) {
			const status = code === "network" ? 0 : code === "unexpected_reply" ? 200 : HTTP_STATUS[code];
			const text = errorText(t, new ApiError(code, diagnostic, status));
			expect(text, code).toBe(t(keys[code]));
			texts.add(text);
		}
		expect(texts.size).toBe(Object.keys(keys).length);
	}
});
