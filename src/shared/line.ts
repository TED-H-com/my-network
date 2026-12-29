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
