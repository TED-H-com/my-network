import { z } from "zod";
import { UI_LANGUAGES } from "./vocab.ts";

const channelId = z.string().max(32).regex(/^\d*$/);
const liffId = z
	.string()
	.max(41)
	.regex(/^(?:\d+-[a-zA-Z0-9]{8})?$/);
const version = z.uuid().nullable();
export const lineDeleteSchema = z.object({ base: z.object({ version }).nullable() });
export const linePutSchema = lineDeleteSchema.extend({
	enabled: z.boolean(),
	channelId,
	channelSecret: z.string().trim().max(1024).nullable(),
	webhook: z.object({ enabled: z.boolean() }),
	liff: z.object({ enabled: z.boolean(), loginChannelId: channelId, liffId }),
});
export type LineInput = z.infer<typeof linePutSchema>;

export const menuTarget = z.enum(["browser", "liff"]);
export const richMenuInputSchema = z.strictObject({
	target: menuTarget.optional(),
	replace: z.boolean().optional(),
});
export type RichMenuInput = z.infer<typeof richMenuInputSchema>;
export const menuFields = z.object({
	unfinishedMenuId: z.string().nullable().default(null),
	richMenuId: z.string().nullable().default(null),
	richMenuTarget: menuTarget.nullable().default(null),
	richMenuLanguage: z.enum(UI_LANGUAGES).nullable().default(null),
	richMenuCreatedAt: z.string().nullable().default(null),
});
export type MenuFields = z.infer<typeof menuFields>;

const link = z.object({ enabled: z.boolean(), linked: z.boolean() });
export const lineViewSchema = z.object({
	version,
	enabled: z.boolean(),
	channelId,
	hasSecret: z.boolean(),
	webhook: link,
	liff: link.extend({ loginChannelId: channelId, liffId }),
	...menuFields.shape,
	bot: z.object({ basicId: z.string(), displayName: z.string() }).nullable(),
	webhookUrl: z.string().nullable(),
	liffEndpointUrl: z.string().nullable(),
	urlReason: z.enum(["public_url_unset", "https_required"]).nullable(),
});
export type LineView = z.infer<typeof lineViewSchema>;

export const liffKeys = ["capture", "cards", "people"] as const;

export type LiffKey = (typeof liffKeys)[number] | "";

export function liffKey(path: string | undefined | null) {
	return liffKeys.find((key) => path === `/${key}`) ?? "";
}

export function liffLoginUrl(key: LiffKey, notice?: LiffNotice) {
	const params = new URLSearchParams();
	if (notice) params.set("notice", notice);
	if (key) params.set("next", `/${key}`);
	return params.size ? `/login?${params}` : "/login";
}

export const liffNoticeSchema = z.enum([
	"line_pending",
	"line_refused",
	"line_mismatch",
	"line_unavailable",
]);
export type LiffNotice = z.infer<typeof liffNoticeSchema>;
export const liffPendingSchema = z.discriminatedUnion("pending", [
	z.object({ pending: z.literal(false) }),
	z.object({ pending: z.literal(true), name: z.string().optional(), tag: z.string() }),
]);
export const liffLinkSchema = z.strictObject({ tag: z.uuid() });

export const lineCheckSchema = z.object({
	ok: z.literal(true),
	bot: lineViewSchema.shape.bot.unwrap(),
	webhookUrl: lineViewSchema.shape.webhookUrl,
	liffEndpointUrl: lineViewSchema.shape.liffEndpointUrl,
});
export type LineCheck = z.infer<typeof lineCheckSchema>;

export const lineLinkCodeSchema = z.object({
	code: z.string().length(8),
	expiresAt: z.iso.datetime(),
});
export type LineLinkCode = z.infer<typeof lineLinkCodeSchema>;

export const lineOutcomes = [
	"busy",
	"oversize",
	"unsigned",
	"invalid",
	"destination",
	"verified",
	"ignored",
	"linked",
	"prompt",
	"file_too_large",
	"full",
	"queued",
	"duplicate",
	"disabled",
	"created",
	"capture_deleted",
	"failed",
	"reply_failed",
	"unavailable",
] as const;
const outcome = z.enum(lineOutcomes);
export const lineWebhookStatusSchema = z.object({
	since: z.iso.datetime(),
	lastSignedAt: z.iso.datetime().nullable(),
	counts: z.partialRecord(outcome, z.int().nonnegative()),
	lastOutcome: outcome.nullable(),
	linkCodeWaiting: z.boolean(),
	linkCodeExpiresAt: z.iso.datetime().nullable(),
});
export type LineWebhookStatus = z.infer<typeof lineWebhookStatusSchema>;

export const richMenuRemoveSchema = z.object({ ...menuFields.shape });
export type RichMenuRemove = z.infer<typeof richMenuRemoveSchema>;
export const richMenuCreateSchema = z.object({
	...menuFields.shape,
	cleanupFailedId: z.string().nullable(),
});
export type RichMenuCreate = z.infer<typeof richMenuCreateSchema>;
export const richMenuCheckSchema = z.object({
	...menuFields.shape,
	exists: z.boolean(),
	linked: z.boolean(),
});
export type RichMenuCheck = z.infer<typeof richMenuCheckSchema>;
export const lineUnlinkSchema = z.object({ ok: z.literal(true) });
