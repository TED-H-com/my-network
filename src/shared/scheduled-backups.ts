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
const failure = attempt.extend({
	outcome: z.literal("failed"),
	message: z.literal(scheduledFailure),
});

// Only these reasons and their numeric bounds may travel from the writer to status.json.
export const backupWriterLimit = z.union([
	z.object({ reason: z.literal("backup_entry_count"), limit: z.int().positive() }),
	z.object({
		reason: z.enum(["backup_row_size", "backup_picture_size", "backup_manifest_size"]),
		maxBytes: z.int().positive(),
	}),
]);
export const incompleteReplacement = z.object({
	reason: z.literal("scheduled_backup_incomplete"),
	missingPhotos: z.int().positive(),
});
export const scheduledAttempt = z.union([
	attempt.extend({ outcome: z.literal("ok"), message: z.never().optional() }),
	failure.extend({
		code: z.literal("internal"),
		// Older status files recorded only the fixed message.
		reason: z.enum(["no_space", "stopped", "failed"]).default("failed"),
	}),
	failure.extend({ code: z.literal("payload_too_large") }).and(backupWriterLimit),
	failure.extend({ code: z.literal("conflict") }).and(incompleteReplacement),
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
			missingPhotos: z.int().nonnegative(),
			createdAt: z.iso.datetime(),
		}),
	),
	lastAttempt: scheduledAttempt.optional(),
	nextCheckAt: z.iso.datetime().optional(),
});
export type ScheduledInput = z.infer<typeof scheduledInput>;
export type ScheduledStatus = z.infer<typeof scheduledStatus>;
