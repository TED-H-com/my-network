import { expect, it } from "vitest";
import { ERROR_CODES, HTTP_STATUS } from "../../shared/errors.ts";
import { type TranslationKey, translate, zhTW } from "../i18n/index.tsx";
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

it("uses selection advice only for multi-card quota refusals", () => {
	const quota = (which: string, selectedCards: unknown) =>
		new ApiError("quota_exceeded", diagnostic, 429, { which, selectedCards });
	for (const t of [zh, en]) {
		for (const count of [undefined, 1, "2"])
			expect(errorText(t, quota("calls", count))).toBe(t("admin.quotaReached"));
		expect(errorText(t, quota("unknown", 2))).toBe(t("admin.quotaReached"));
		expect(errorText(t, new ApiError("conflict", diagnostic, 409, quota("calls", 2).details))).toBe(
			t("errors.conflict"),
		);
	}
	expect(errorText(en, quota("calls", 151))).toContain("AI calls left this month for 151 cards");
	expect(errorText(zh, quota("calls", 151))).toContain("AI 呼叫次數不足以辨識這 151 張名片");
	expect(errorText(en, quota("tokens", 151))).toContain("at least one token");
	expect(errorText(zh, quota("tokens", 151))).toContain("至少需要一個 Token");
});

it.each([
	["ask_fallback_length", 200, "縮短問題", "shorter question"],
	["ask_word_length", 60, "關鍵字", "keyword"],
	["ask_alternatives", 8, "種寫法", "alternatives"],
	["ask_tags", 50, "標籤", "tag filters"],
	["ask_groups", 8, "組", "groups"],
	["ask_summary_length", 300, "摘要", "summary"],
] as const)("explains %s and its limit in both languages", (reason, limit, local, english) => {
	const error = new ApiError(
		reason === "ask_fallback_length" ? "bad_request" : "upstream_failed",
		diagnostic,
		reason === "ask_fallback_length" ? 400 : 502,
		{ reason, limit },
	);
	expect(errorText(zh, error)).toContain(local);
	expect(errorText(en, error)).toContain(english);
	for (const t of [zh, en]) expect(errorText(t, error)).toContain(String(limit));
});

it.each([
	["roleContacts", 100, "單一身分的聯絡方式筆數", "contact details per role"],
	["titles", 50, "單一身分的職稱數量", "titles per role"],
] as const)(
	"explains how to retry undo at the %s limit in both languages",
	(field, limit, local, english) => {
		const details = { reason: "person_merge_limit", field, limit };
		const undo = new ApiError("bad_request", diagnostic, 400, { ...details, operation: "undo" });
		expect(errorText(en, undo)).toBe(
			`Cannot undo this merge. One contact would exceed the limit of ${limit} ${english}. Nothing changed. Edit the merged contact to make room, then try again.`,
		);
		expect(errorText(zh, undo)).toBe(
			`無法取消合併。取消後，${local}會超過上限（${limit}）。資料未變更。請先編輯合併後的聯絡人，騰出空間後再試一次。`,
		);
		const merge = new ApiError("bad_request", diagnostic, 400, details);
		expect(errorText(en, merge)).toMatch(/^Cannot merge\./);
		expect(errorText(zh, merge)).toMatch(/^無法合併。/);
	},
);

it("explains how to free a role slot only for undo at the role count limit", () => {
	const details = { reason: "person_merge_limit", field: "identities", limit: 100 };
	const undo = new ApiError("bad_request", diagnostic, 400, { ...details, operation: "undo" });
	expect(errorText(en, undo)).toMatch(/100 roles.*Nothing changed.*position.*Back.*retry/);
	expect(errorText(zh, undo)).toMatch(/100 個身分.*資料未變更.*順序.*上一頁.*重試/);
	const merge = new ApiError("bad_request", diagnostic, 400, details);
	expect(errorText(en, merge)).toMatch(/^Cannot merge.*100 roles/);
	expect(errorText(zh, merge)).toMatch(/^無法合併.*身分數量.*100/);
});

it("explains the tag limit and affected contact count in both languages", () => {
	const failure = (atLimit: number) =>
		new ApiError("conflict", diagnostic, 409, { reason: "tag_limit", limit: 200, atLimit });
	expect(errorText(zh, failure(1))).toContain("一位聯絡人的標籤會超過 200 個");
	expect(errorText(en, failure(1))).toContain("One contact would exceed the limit of 200 tags");
	// Card confirmation uses the same refusal, so the text must not claim anything else was saved.
	expect(errorText(en, failure(1))).toMatch(/^Nothing was saved\./);
	expect(errorText(zh, failure(1))).toMatch(/^這次未儲存任何變更/);
	expect(errorText(zh, failure(3))).toContain("3 位聯絡人的標籤會超過每人 200 個");
	expect(errorText(en, failure(3))).toContain("3 contacts would exceed the limit of 200 tags");
});

it("uses actionable reasons in both languages, including stored background failures", () => {
	const keys: Record<string, TranslationKey> = {
		wallet_app: "admin.walletApp",
		wallet_version: "admin.walletVersion",
		wallet_shape: "admin.walletShape",
		google_email: "admin.googleEmailScope",
		google_busy: "admin.googleBusy",
		signatures_unreadable: "people.letter.unreadable",
		qr_unavailable: "people.noQr",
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

it("explains LINE credential, login and concurrent edit failures in both languages", () => {
	for (const [reason, key] of [
		["line_credentials", "lineCredentials"],
		["line_liff", "lineLiff"],
		["line_changed", "lineChanged"],
		["line_disabled", "lineDisabled"],
		["line_owner", "lineOwner"],
		["line_menu_busy", "lineMenuBusy"],
		["line_menu_replace", "lineMenuReplace"],
		["line_menu_liff", "lineMenuLiff"],
		["public_url_unset", "lineMenuUrl"],
		["https_required", "lineMenuHttps"],
	] as const) {
		const error = new ApiError(
			["line_changed", "line_menu_busy", "line_menu_replace"].includes(reason)
				? "conflict"
				: "not_configured",
			diagnostic,
			409,
			{ reason },
		);
		for (const t of [zh, en]) expect(errorText(t, error)).toBe(t(`errors.${key}`));
	}
});

it("gives each wallet refusal and row reason its own localized message", () => {
	const reasons = Object.keys(zhTW.errors.wallet);
	for (const t of [zh, en]) {
		const texts = new Set<string>();
		for (const reason of reasons) {
			const message = errorText(
				t,
				new ApiError("bad_request", diagnostic, 400, { reason, limit: 100, size: 101, count: 0 }),
			);
			expect(message, reason).not.toMatch(/NaN|[{}]|^errors\.|還原|restor/i);
			expect(message, reason).toMatch(t === zh ? /\p{Script=Han}/u : /[a-z]/i);
			expect(message, reason).not.toBe(t("errors.badRequest"));
			texts.add(message);
		}
		expect(texts.size).toBe(reasons.length);
	}
});
it("shows the name and time for an uncertain LINE creation only with complete details", () => {
	const fields = {
		creationUncertain: true,
		name: "My Network 2026-12-01",
		createdAt: "2026-12-01T12:34:56.000Z",
	};
	const failure = (patch: object) =>
		new ApiError("upstream_failed", diagnostic, 502, { ...fields, ...patch });
	for (const t of [zh, en]) {
		const message = errorText(t, failure({}));
		expect(message).toContain(fields.name);
		expect(message).toContain(fields.createdAt);
		for (const patch of [{ creationUncertain: false }, { createdAt: null }, { name: null }])
			expect(errorText(t, failure(patch))).toBe(t("errors.upstreamFailed"));
	}
});

it("explains research consent, completion and acceptance errors in both languages", () => {
	for (const reason of Object.keys(zhTW.errors.research)) {
		const error = new ApiError("conflict", diagnostic, 409, { reason });
		expect(errorText(zh, error)).toBe(
			zhTW.errors.research[reason as keyof typeof zhTW.errors.research],
		);
		expect(errorText(en, error)).toMatch(/[a-z]/i);
		expect(errorText(en, error)).not.toMatch(/\p{Script=Han}|English server diagnostic|^errors\./u);
	}
});

it.each([
	["picture_changed", "conflict", "名片圖片已變更", "The card picture changed"],
	["no_provider", "not_configured", "尚未設定 AI", "No AI provider is set"],
	["not_requested", "conflict", "用 AI 辨識", "Read with AI"],
	["destination_changed", "conflict", "核對新的傳送目的地", "Check the new destination"],
	["wording_off", "not_configured", "追蹤信的用字建議已關閉", "AI wording suggestions are off"],
	["followup_wording", "not_configured", "請先設定 AI 服務", "Set up an AI provider"],
	[
		"scheduled_backups_changed",
		"conflict",
		"定期備份設定已變更",
		"Scheduled backup settings changed",
	],
	["wording_changed", "conflict", "追蹤信的用字設定已變更", "Follow-up wording settings changed"],
] as const)("explains %s in both languages", (reason, code, local, english) => {
	const details = reason === "followup_wording" ? { feature: reason } : { reason };
	const error = new ApiError(code, diagnostic, 409, details);
	expect(errorText(zh, error)).toContain(local);
	expect(errorText(en, error)).toContain(english);
});

it.each([
	["backup_row_size", { maxBytes: 64 * 1024 ** 2 }, "64 MiB", "一筆", "record"],
	["backup_picture_size", { maxBytes: 256 * 1024 ** 2 }, "256 MiB", "圖片", "picture"],
	["backup_manifest_size", { maxBytes: 144 * 1024 ** 2 }, "144 MiB", "清單", "manifest"],
	["backup_entry_count", { limit: 2000000 }, "2000000", "項目", "entries"],
] as const)("identifies the backup limit for %s", (reason, details, limit, local, english) => {
	const error = new ApiError("payload_too_large", diagnostic, 413, { reason, ...details });
	expect(errorText(zh, error)).toContain(local);
	expect(errorText(en, error)).toContain(english);
	for (const t of [zh, en]) {
		expect(errorText(t, error)).toContain(limit);
		const incomplete = new ApiError("payload_too_large", diagnostic, 413, { reason });
		expect(errorText(t, incomplete)).toBe(t("errors.tooLarge"));
	}
});

it("describes whole draft byte limits without exposing stored diagnostics", () => {
	const failure = "upstream_failed/too_long: draftBytes > 4194304";
	expect(storedErrorText(zh, failure)).toContain("整份草稿超過 4 MiB");
	expect(storedErrorText(en, failure)).toContain("The whole draft exceeds 4 MiB");
	expect(storedErrorText(en, "upstream_failed/too_long: unknown > 500")).toBe(
		en("errors.upstreamFailed"),
	);
});
