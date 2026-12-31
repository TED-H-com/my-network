import { PERSON_LIMITS, ROLE_LIMITS } from "../../shared/edit.ts";
import {
	type OmittedQrCode,
	READING_LISTS,
	type ReadingLimit,
	readingLimitSchema,
} from "../../shared/extraction.ts";
import { parseFailure } from "../../shared/failure.ts";
import { type MergeLimit, mergeLimits } from "../../shared/merge-preview.ts";
import { canCancelWork, workName } from "../../shared/restore-work.ts";
import { FACE_STATES } from "../../shared/vocab.ts";
import { errorsZh } from "../i18n/areas/errors.ts";
import { bytes } from "../i18n/format.ts";
import type { TranslateFn, TranslationKey } from "../i18n/index.tsx";
import { ApiError, isErrorCode } from "./client.ts";

export type ApiFailure = Pick<ApiError, "code" | "reason" | "details">;
type Messages = Record<ApiFailure["code"], TranslationKey>;

export type ErrorMessages = Partial<Messages>;

const messages: Messages = {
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
};

export const googleMessages = {
	conflict: "admin.googleChanged",
	rate_limited: "admin.googleQuota",
	not_configured: "admin.googleReconnect",
	not_found: "admin.googleMissing",
	upstream_failed: "admin.googleError",
} as const satisfies ErrorMessages;

export const googleConnectMessages = {
	...googleMessages,
	bad_request: "admin.googleDenied",
	not_configured: "admin.googleDenied",
	upstream_failed: "admin.googleDenied",
} as const satisfies ErrorMessages;

export function mergeLimitMessage(t: TranslateFn, field: MergeLimit, undo = false) {
	if (undo && field === "identities")
		return t("people.undoRoleLimit", { limit: mergeLimits.identities });
	return t(undo ? "people.undoLimit" : "people.mergeLimit", {
		field: t(`people.mergeField.${field}`),
		limit: mergeLimits[field] ?? 0,
	});
}

function readingLimitText(t: TranslateFn, { field, limit }: ReadingLimit) {
	if (field === "draftBytes") return t("cards.longDraft", { limit: limit / 1024 ** 2 });
	const list = READING_LISTS.some((name) => field === name);
	return t(list ? "cards.longList" : "cards.longField", {
		field: t(`cards.readingField.${field}`),
		limit,
	});
}

export function qrOmissionText(t: TranslateFn, omission: OmittedQrCode) {
	return omission.reason === "text_too_long"
		? t("cards.qrTextOmitted", { limit: omission.limit })
		: t("cards.qrFieldOmitted", { why: readingLimitText(t, omission) });
}

/** Render live errors and structured queue entries with the owner's current translator. */
export function errorText(
	t: TranslateFn,
	error: Error | ApiFailure,
	overrides: ErrorMessages = {},
): string {
	if (error instanceof Error && !(error instanceof ApiError)) return error.message;
	const { code, reason, details } = error;
	const { selectedCards, which } = details;
	if (code === "quota_exceeded" && typeof selectedCards === "number" && selectedCards > 1) {
		if (which === "calls") return t("admin.quotaCalls", { count: selectedCards });
		if (which === "tokens") return t("admin.quotaTokens", { count: selectedCards });
	}
	if (
		code === "bad_request" &&
		typeof details.field === "string" &&
		details.field.startsWith("draft")
	)
		return t("cards.invalidDraft", { field: details.field });
	if (
		details.creationUncertain === true &&
		typeof details.name === "string" &&
		typeof details.createdAt === "string"
	)
		return t("errors.lineMenuCreateUncertain", { name: details.name, time: details.createdAt });
	const limit = details.maxBytes;
	if (Object.hasOwn(errorsZh.wallet, reason ?? "")) {
		const key = reason as keyof typeof errorsZh.wallet;
		return t(`errors.wallet.${key}`, {
			limit: Number(details.limit ?? limit),
			size: Number(details.size),
			count: Number(details.count),
		});
	}
	if (Object.hasOwn(errorsZh.ask, reason ?? "") && typeof details.limit === "number") {
		const key = reason as keyof typeof errorsZh.ask;
		return t(`errors.ask.${key}`, { limit: details.limit });
	}
	if (Object.hasOwn(errorsZh.research, reason ?? "")) {
		const key = reason as keyof typeof errorsZh.research;
		return t(`errors.research.${key}`);
	}
	switch (reason) {
		case "signatures_unreadable":
			return t("people.letter.unreadable");
		case "qr_unavailable":
			return t("people.noQr");
		case "client_key_reused":
			return t("people.creationConflict");
		case "picture_changed":
			return t("errors.pictureChanged");
		case "no_provider":
			return t("cards.manual");
		case "wording_off":
			return t("errors.wordingOff");
		case "wording_changed":
			return t("errors.wordingChanged");
		case "scheduled_backups_changed":
			return t("errors.scheduleChanged");
		case "not_requested":
			return t("cards.compare.consent");
		case "destination_changed":
			return t("cards.destinationChanged");
		case "reading_selection":
			return t("cards.compare.incomplete");
		case "no_reading":
			return t("cards.noReading");
		case "capture_deleted":
			return t("capture.deleted");
		case "multiple_self_profiles":
			return t("people.restoreSelfConflict");
		case "person_merge_limit":
			if (typeof details.field === "string" && Object.hasOwn(mergeLimits, details.field))
				return mergeLimitMessage(t, details.field as MergeLimit, details.operation === "undo");
			break;
		case "role_limit":
			return t("people.roleLimit", ROLE_LIMITS);
		case "tag_limit": {
			const limit = typeof details.limit === "number" ? details.limit : PERSON_LIMITS.tags;
			return typeof details.atLimit === "number" && details.atLimit > 1
				? t("people.tagLimitMany", { limit, n: details.atLimit })
				: t("people.tagLimit", { limit });
		}
		case "google_import_stale":
			return t("admin.googleImportStale");
		case "google_busy":
			return t("admin.googleBusy");
		case "google_delete_in_progress":
			return t("people.googleDeleting");
		case "google_delete_unconfirmed":
			return t("people.googleDeleteUnconfirmed");
		case "stale_merge":
			return t("people.undoStale");
		case "later_person_merge":
			return t("people.undoLaterPersonMerge");
		case "later_role_merge":
			return t("people.undoLaterRoleMerge");
		case "not_merged":
			return t("people.undoNotMerged");
		case "missing_merge":
			return t("people.undoMissingMerge");
		case "merge_mismatch":
			return t("people.undoMismatch");
		case "organization_merged_again":
			return t("overview.undoLaterOrganization");
		case "organization_role_changed":
			return t("overview.undoChangedRole");
		case "organization_name_required":
			return t("overview.undoNameRequired");
		case "organization_assignments_unknown":
			return t("overview.undoAssignmentsUnknown");
		case "line_disabled":
			return t("errors.lineDisabled");
		case "line_owner":
			return t("errors.lineOwner");
		case "line_menu_busy":
			return t("errors.lineMenuBusy");
		case "line_menu_replace":
			return t("errors.lineMenuReplace");
		case "line_menu_liff":
			return t("errors.lineMenuLiff");
		case "public_url_unset":
			return t("errors.lineMenuUrl");
		case "https_required":
			return t("errors.lineMenuHttps");
		case "line_changed":
			return t("errors.lineChanged");
		case "line_credentials":
			return t("errors.lineCredentials");
		case "line_liff":
			return t("errors.lineLiff");
		case "google_email":
			return t("admin.googleEmailScope");
		case "wallet_app":
			return t("admin.walletApp");
		case "wallet_version":
			return t("admin.walletVersion");
		case "wallet_shape":
			return t("admin.walletShape");
		case "scheduled_backup_consent":
			return t("admin.scheduledAccept");
		case "scheduled_backup_incomplete":
			if (typeof details.missingPhotos === "number")
				return t(details.missingPhotos === 1 ? "admin.scheduledKeptOne" : "admin.scheduledKept", {
					count: details.missingPhotos,
				});
			break;
		case "scheduled_backup_changed":
			return t("admin.scheduledChanged");
		case "scheduled_backup_busy":
			return t("admin.scheduledBusy");
		case "scheduled_backup_off":
			return t("admin.scheduledOff");
		case "scheduled_backup_failed":
			return t("admin.scheduledError");
		case "restore_busy": {
			const key = workName(details.work);
			return t(canCancelWork(key) ? "errors.restoreCancel" : "errors.restoreWait", {
				work: t(`errors.restoreWork.${key}`),
			});
		}
		case "backup_replaced":
			return t("admin.backupReplaced");
		case "backup_inspection_busy":
			return t("admin.backupInspectionBusy");
		case "backup_newer":
			return t("admin.backupNewer");
		case "backup_unknown_schema":
			return t("admin.backupUnknown");
		case "backup_entry_count":
			if (typeof details.limit === "number")
				return t("errors.backupEntries", { limit: details.limit });
			break;
		case "backup_row_size":
			if (typeof limit === "number") return t("errors.backupRow", { limit: bytes(limit) });
			break;
		case "backup_picture_size":
			if (typeof limit === "number") return t("errors.backupPicture", { limit: bytes(limit) });
			break;
		case "backup_manifest_size":
			if (typeof limit === "number") return t("errors.backupManifest", { limit: bytes(limit) });
			break;
		case "backup_expanded_size":
			if (typeof limit === "number") return t("admin.backupExpandedSize", { limit: bytes(limit) });
			break;
		case "backup_compression_ratio":
			if (typeof details.maxRatio === "number")
				return t("admin.backupCompressionRatio", { ratio: details.maxRatio });
			break;
		case "auth":
			return t("errors.serviceAuth");
		case "refused":
			return t("errors.refused");
		case "truncated":
			return t("errors.truncated");
		case "too_long": {
			const issue = readingLimitSchema.safeParse(details);
			if (issue.success) return t("cards.readingRefused", { why: readingLimitText(t, issue.data) });
			break;
		}
		case "malformed":
			return t("errors.malformed");
		case "read_only_token":
			return t("errors.readOnly");
		case "session_required":
		case "login_required":
			return t("errors.unauthorized");
		case "cross_site":
			return t("errors.crossSite");
		case "supabase_login":
			return t("auth.setupNotNeeded");
		case "setup_required":
			return t("errors.setupRequired");
		case "already_set_up":
			return t("errors.alreadySetUp");
		case "wrong_passphrase":
			return t("auth.wrongPassphrase");
		case "invalid_setup_code":
			return t("auth.wrongSetupCode");
		case "passphrase_too_long":
			return t("errors.passphraseTooLong");
		case "passphrase_too_short":
			if (typeof details.minLength === "number")
				return t("auth.passphraseTooShort", { min: details.minLength });
			break;
	}
	if (code === "not_configured") {
		if (details.feature === "followup_wording") return t("errors.wordingProvider");
		if (details.feature === "ask") return t("people.unconfigured");
		if (details.feature === "tag_suggestions") return t("errors.tagsManual");
		const face = FACE_STATES.find((state) => state === details.faceModels);
		if (face && face !== "ready") return t(`overview.face.${face}`);
	}
	if (code === "conflict" && details.cardChanged) return t("cards.conflict");
	if (code === "payload_too_large" && typeof limit === "number")
		return t("admin.tooLarge", { limit: bytes(limit) });
	const seconds = details.retryAfterSeconds;
	if (code === "rate_limited" && typeof seconds === "number" && seconds > 0)
		return t("errors.retryAfter", { seconds: Math.ceil(seconds) });
	return t(overrides[code] ?? messages[code]);
}

/** Background jobs store code/reason followed by diagnostic text. */
export function storedErrorText(
	t: TranslateFn,
	line: string,
	overrides: ErrorMessages = {},
): string {
	const failure = parseFailure(line);
	if (!failure || !isErrorCode(failure.code)) return t(overrides.internal ?? "errors.internal");
	return errorText(
		t,
		{ code: failure.code, reason: failure.reason, details: failure.details ?? {} },
		overrides,
	);
}
