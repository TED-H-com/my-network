import { z } from "zod";

export const scheduledName = /^my-network-(\d{4}-(?:0[1-9]|1[0-2]))\.zip$/;
const period = z.string().regex(/^\d{4}-(?:0[1-9]|1[0-2])$/);
export const scheduledSettings = z.object({
	enabled: z.boolean(),
	includePhotos: z.boolean(),
});
export const scheduledInput = scheduledSettings.extend({
	base: scheduledSettings.nullable(),
	retentionAccepted: z.boolean().catch(false).optional(),
});

const checksum = z.string().regex(/^[0-9a-f]{64}$/);
export const scheduledRun = z.object({
	replace: scheduledSettings.extend({ period, sha256: checksum }).optional(),
});
export type ScheduledReplacement = z.infer<typeof scheduledRun>["replace"];

export const scheduledFailure = "The scheduled backup could not be completed.";
const attempt = z.object({ at: z.iso.datetime(), removed: z.array(period) });
export const scheduledAttempt = z.discriminatedUnion("outcome", [
	attempt.extend({ outcome: z.literal("ok"), message: z.never().optional() }),
	attempt.extend({
		outcome: z.literal("failed"),
		code: z.literal("internal"),
		message: z.literal(scheduledFailure),
		// Older status files recorded only the fixed message.
		reason: z.enum(["no_space", "stopped", "failed"]).default("failed"),
	}),
]);
export const scheduledStatus = scheduledSettings.extend({
	currentPeriod: period,
	damaged: z.array(period),
	backups: z.array(
		z.object({
			period,
			name: z.string().regex(scheduledName),
			bytes: z.int().nonnegative(),
			sha256: checksum,
			hasPhotos: z.boolean(),
			createdAt: z.iso.datetime(),
		}),
	),
	lastAttempt: scheduledAttempt.optional(),
	nextCheckAt: z.iso.datetime().optional(),
});
export type ScheduledInput = z.infer<typeof scheduledInput>;
export type ScheduledStatus = z.infer<typeof scheduledStatus>;
export type ScheduledAttempt = z.infer<typeof scheduledAttempt>;
