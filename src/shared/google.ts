import { z } from "zod";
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
export const googleOptionsInputSchema = z.strictObject({
	tagIds: googleOptionsSchema.shape.tagIds.removeDefault(),
	daily: googleOptionsSchema.shape.daily.removeDefault(),
});
export type GoogleOptions = z.infer<typeof googleOptionsSchema>;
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
	httpStatus: z.number().nullable(),
});
export type GoogleResult = z.infer<typeof googleResultSchema>;
export const googleStartOverSchema = z.strictObject({
	email: z.email(),
	linkEmail: z.email().nullable(),
	confirmed: z.literal(true),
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
	conflicts: z.number(),
	last: googleResultSchema.nullable(),
});
export type GoogleStatus = z.infer<typeof googleStatusSchema>;

// Only mapped fields are kept in a review. Never include transport metadata or credentials.
export const googleValuesSchema = z
	.object({
		name: z.string(),
		nickname: z.string(),
		organization: z.string(),
		phones: z.array(z.string()),
		emails: z.array(z.string()),
		addresses: z.array(z.string()),
		websites: z.array(z.string()),
		labels: z.array(z.string()),
		notes: z.string(),
	})
	.partial();
export type GoogleValues = z.infer<typeof googleValuesSchema>;
export const googleDeletedSchema = z.object({ resourceName: z.string() });
export const googleConflictSchema = z.object({
	resourceName: z.string(),
	etag: z.string(),
	hash: z.string(),
	deferred: z.boolean().default(false),
	mine: googleValuesSchema,
	google: googleValuesSchema,
});
