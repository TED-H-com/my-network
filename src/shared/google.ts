import { z } from "zod";
import { entityId } from "./entity-id.ts";
import { ERROR_CODES } from "./errors.ts";

export const googleClientSchema = z.object({
	clientId: z.string().trim().min(1).max(1024),
	clientSecret: z.string().trim().min(1).max(4096),
});
export const googleOptionsSchema = z.object({
	// null is everyone. An empty or obsolete tag selection must never expand to everyone.
	tagIds: z.array(z.string().min(1)).max(500).nullable().default(null),
	daily: z.boolean().default(false),
});
export const googleOptionValuesSchema = z.strictObject({
	tagIds: googleOptionsSchema.shape.tagIds.removeDefault(),
	daily: googleOptionsSchema.shape.daily.removeDefault(),
});
const requestedOptions = googleOptionValuesSchema.extend({
	tagIds: z.array(entityId).max(500).nullable(),
});
export const googleOptionsInputSchema = requestedOptions.extend({
	base: requestedOptions.refine(({ tagIds }) => tagIds?.length !== 0).nullable(),
});
export type GoogleOptions = z.infer<typeof googleOptionsSchema>;
export const googleBusyMessage = "Google Contacts sync is running. Try again when it finishes.";
export const googleResultSchema = z.object({
	jobId: z.string(),
	at: z.string(),
	created: z.number(),
	updated: z.number(),
	unchanged: z.number(),
	skipped: z.number().default(0),
	conflicts: z.number(),
	failed: z.number(),
	cancelled: z.boolean(),
	error: z.enum(ERROR_CODES).nullable(),
	reason: z.literal("google_busy").optional(),
	// Older installations stored the send-specific wording in run history.
	message: z
		.literal([googleBusyMessage, "A Google Contacts send is running. Try again when it finishes."])
		.optional(),
	httpStatus: z.number().nullable(),
});
export type GoogleResult = z.infer<typeof googleResultSchema>;
export const googleReceiveSchema = googleResultSchema
	.pick({
		jobId: true,
		at: true,
		failed: true,
		cancelled: true,
		error: true,
		reason: true,
		message: true,
		httpStatus: true,
	})
	.extend({
		changed: z.number(),
		deleted: z.number(),
		unlinked: z.number().optional(),
		fullReadAt: z.string().optional(),
		dailyStopped: z.boolean().optional(),
	});
export type GoogleReceive = z.infer<typeof googleReceiveSchema>;
export const receiveMessages = {
	en: {
		googleDailyStopped: "Daily sync stopped while receiving changes. Nothing was sent.",
		googleUnlinked: "Unlinked Google contacts at the last full read on {date} · {count}",
	},
	"zh-TW": {
		googleDailyStopped: "每日同步在接收變更時停止，未傳送任何資料。",
		googleUnlinked: "上次完整讀取（{date}）時，Google 中有 {count} 筆聯絡人尚未連結。",
	},
} as const;
export const googleStartOverSchema = z.strictObject({
	email: z.email(),
	linkEmail: z.email().nullable(),
	confirmed: z.literal(true),
});
const sendAgainOutcome = z.enum(["resume", "create", "ask"]);
export const googleSendAgainSchema = z.strictObject({
	personId: z.string().min(1),
	resourceName: z.string().min(1),
	preview: z.boolean().optional(),
	expected: sendAgainOutcome.optional(),
});
export type GoogleSendAgain = z.infer<typeof googleSendAgainSchema>;
export const googleSendAgainResultSchema = z.object({
	personId: z.string(),
	outcome: sendAgainOutcome,
});
export const googleStatusSchema = z.object({
	redirectUri: z.string().nullable(),
	configured: z.boolean(),
	connected: z.boolean(),
	reconnect: z.boolean(),
	email: z.email().nullable(),
	linkEmail: z.email().nullable(),
	accountMismatch: z.boolean(),
	options: googleOptionsSchema,
	pending: z.number(),
	active: z.boolean(),
	importPreview: z.object({ count: z.int().nonnegative(), at: z.string() }).optional(),
	unlinkedRead: z.object({ unlinked: z.number(), fullReadAt: z.string() }).optional(),
	stopped: z.number(),
	stoppedContacts: z
		.array(
			z.object({
				personId: z.string(),
				resourceName: z.string(),
				name: z.string(),
				lastSyncedAt: z.string(),
			}),
		)
		.optional(),
	conflicts: z.number(),
	last: googleResultSchema.nullable(),
	lastReceive: googleReceiveSchema.nullable(),
});
export type GoogleStatus = z.infer<typeof googleStatusSchema>;

// Only mapped fields are kept in a review. Never include transport metadata or credentials.
const part = z.union([
	z.string(),
	z.boolean(),
	z.number(),
	z.object({
		year: z.number().optional(),
		month: z.number().optional(),
		day: z.number().optional(),
	}),
]);
export type GooglePart = z.infer<typeof part>;
const row = z.record(z.string(), part);
const differences = z.object({
	// The nth entry on each side describes the same edit. Unpaired rows
	// never occupy a slot in those parallel lists.
	entries: z.array(row),
	added: z.array(row).optional(),
	removed: z.array(row).optional(),
	orderOnly: z.boolean().optional(),
});
export const googleValuesSchema = z
	.object({
		name: differences,
		nickname: differences,
		organization: differences,
		phones: differences,
		emails: differences,
		addresses: differences,
		websites: differences,
		labels: z.array(z.string()),
		notes: z.union([z.string(), differences]),
	})
	.partial();
export type GoogleValues = z.infer<typeof googleValuesSchema>;
export const googleReplaceSchema = z.object({ resourceName: z.string() });
export const googleDeletedSchema = googleReplaceSchema.extend({
	mergedWith: z.object({ personId: z.string(), resourceName: z.string() }).optional(),
});
export const googleMergedSchema = z.object({
	contributors: z.array(z.string()).optional(),
	mergedId: z.string(),
	mergedName: z.string(),
	linkedResourceName: z.string(),
	resourceName: z.string(),
	etag: z.string(),
	hash: z.string(),
	deferred: z.boolean().default(false),
	google: googleValuesSchema,
});
const incomingSchema = z.object({
	before: googleValuesSchema,
	after: googleValuesSchema,
	manual: z.array(googleValuesSchema.keyof()),
	destinations: z.array(z.object({ value: z.string(), role: z.string().nullable() })),
	updateTime: z.string().nullable(),
});
// Local provenance accompanies the stored comparison, never the People API payload.
export const googleOriginSchema = z.object({
	written: z.string().optional(),
	split: z.number().optional(),
	noteLength: z.number().optional(),
	/** Each exported role followed by its titles, in summary order. */
	summaryIds: z.array(z.array(z.string())).optional(),
	roleId: z.string().optional(),
	titleIds: z.array(z.string()).optional(),
});
export type GoogleOrigin = z.infer<typeof googleOriginSchema>;
export const googleConflictSchema = z.object({
	contributors: z.array(z.string()).optional(),
	/** Ordered with change-log IDs, even when a refreshed question retains its ID. */
	revision: z.string().optional(),
	/** Field revisions on which this comparison was based, including after an answer. */
	agreements: z.record(z.string(), googleOriginSchema).optional(),
	localJob: googleOriginSchema.optional(),
	destinationRoleId: z.string().optional(),
	proposalHash: z.string().optional(),
	previewHash: z.string().optional(),
	received: incomingSchema.optional(),
	take: incomingSchema.optional(),
	resourceName: z.string(),
	etag: z.string(),
	hash: z.string(),
	deferred: z.boolean().default(false),
	mine: googleValuesSchema,
	google: googleValuesSchema,
});
