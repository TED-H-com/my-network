import { z } from "zod";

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

const link = z.object({ enabled: z.boolean(), linked: z.boolean() });
export const lineViewSchema = z.object({
	version,
	enabled: z.boolean(),
	channelId,
	hasSecret: z.boolean(),
	webhook: link,
	liff: link.extend({ loginChannelId: channelId, liffId }),
	richMenuId: z.string().nullable(),
	bot: z.object({ basicId: z.string(), displayName: z.string() }).nullable(),
	webhookUrl: z.string().nullable(),
	liffEndpointUrl: z.string().nullable(),
	urlReason: z.enum(["public_url_unset", "https_required"]).nullable(),
});
export type LineView = z.infer<typeof lineViewSchema>;
