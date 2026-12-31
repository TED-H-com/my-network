import { AppError, badRequest, notFound } from "../../shared/errors.ts";
import { localDate } from "../../shared/ids.ts";
import {
	backupWriterLimit,
	incompleteReplacement,
	type ScheduledInput,
	type ScheduledReplacement,
	type ScheduledStatus,
	scheduledAttempt,
	scheduledFailure,
} from "../../shared/scheduled-backups.ts";
import type { AppContext } from "../context.ts";
import { withWork } from "../jobs/maintenance.ts";
import {
	directory,
	diskFull,
	listPairs,
	pair,
	readAttempt,
	recoverPublications,
	removePair,
	type StoredAttempt,
	saveAttempt,
	takeLock,
	writePair,
} from "./scheduled-files.ts";
import { readSetting, saveSettingForm } from "./settings.ts";

export async function configureSchedule(ctx: AppContext, input: ScheduledInput) {
	const { enabled, includePhotos } = input;
	if (enabled && input.retentionAccepted !== true) {
		throw badRequest("Accept the retention rule to turn on scheduled backups.", {
			reason: "scheduled_backup_consent",
		});
	}
	await saveSettingForm(ctx, "scheduledBackups", { enabled, includePhotos }, input.base);
	ctx.events.publish({ type: "system" });
}

function busy() {
	return new AppError("conflict", "A scheduled backup is in progress.", {
		details: { reason: "scheduled_backup_busy" },
	});
}

function changed() {
	return new AppError("conflict", "The scheduled backup or its settings changed.", {
		details: { reason: "scheduled_backup_changed" },
	});
}

function failureReason(error: unknown, signal: AbortSignal) {
	if (signal.aborted) return { code: "internal", reason: "stopped" } as const;
	if (diskFull(error)) return { code: "internal", reason: "no_space" } as const;
	if (error instanceof AppError && error.code === "payload_too_large") {
		const limit = backupWriterLimit.safeParse(error.details);
		if (limit.success) return { code: error.code, ...limit.data } as const;
	}
	if (error instanceof AppError && error.code === "conflict") {
		const refusal = incompleteReplacement.safeParse(error.details);
		if (refusal.success) return { code: error.code, ...refusal.data } as const;
	}
	return { code: "internal", reason: "failed" } as const;
}

function automaticFailure(attempt: StoredAttempt | undefined) {
	if (attempt?.outcome !== "failed" || attempt.reason === "stopped") return null;
	return attempt.automaticFailureAt === undefined ? attempt.at : attempt.automaticFailureAt;
}

function createSchedule(ctx: AppContext) {
	const shutdown = new AbortController();
	let active: Promise<void> | undefined;
	let lastAttempt: StoredAttempt | undefined;
	let nextCheckAt: string | undefined;
	let timer: NodeJS.Timeout | undefined;

	async function loadAttempt(dir: string | undefined) {
		const stored = dir && (await readAttempt(dir));
		if (stored && (!lastAttempt || stored.at > lastAttempt.at)) lastAttempt = stored;
	}

	const period = (now: Date) => localDate(ctx.config.timeZone, now).slice(0, 7);

	async function status(): Promise<ScheduledStatus> {
		const settings = await readSetting(ctx.db, "scheduledBackups");
		const dir = await directory(ctx);
		await loadAttempt(dir);
		return {
			...settings,
			currentPeriod: period(ctx.now()),
			...(await listPairs(ctx, dir, "status")),
			...(lastAttempt && { lastAttempt: scheduledAttempt.parse(lastAttempt) }),
			...(nextCheckAt && { nextCheckAt }),
		};
	}

	async function attempt(manual: boolean, replace: ScheduledReplacement) {
		if (!replace && !(await readSetting(ctx.db, "scheduledBackups")).enabled) {
			if (manual)
				throw new AppError("not_configured", "Scheduled backups are off.", {
					details: { reason: "scheduled_backup_off" },
				});
			return;
		}
		const now = ctx.now();
		const name = `my-network-${period(now)}.zip`;
		const at = now.toISOString();
		const removed: string[] = [];
		let result: StoredAttempt | undefined;
		let dir: string | undefined;
		let lock: Awaited<ReturnType<typeof takeLock>>;
		try {
			dir = await directory(ctx, true);
			if (!dir) throw new AppError("internal", scheduledFailure);
			lock = await takeLock(ctx, dir);
			if (!lock) {
				if (manual) throw busy();
				return;
			}
			await recoverPublications(ctx, dir, shutdown.signal);
			await loadAttempt(dir);
			const failedAt = automaticFailure(lastAttempt);
			if (!manual && failedAt && now.getTime() - Date.parse(failedAt) < 24 * 60 * 60_000) return;
			const current = await pair(ctx, dir, name, shutdown.signal);
			if (!manual && current) return;
			const settings = await readSetting(ctx.db, "scheduledBackups");
			if (!settings.enabled) {
				if (manual) throw changed();
				return;
			}
			if (
				replace
					? replace.sha256 !== current?.sha256 ||
						replace.period !== period(now) ||
						replace.enabled !== settings.enabled ||
						replace.includePhotos !== settings.includePhotos
					: current
			)
				throw changed();

			await writePair(ctx, dir, name, {
				includePhotos: settings.includePhotos,
				signal: shutdown.signal,
				owned: lock.owned,
				replacing: current,
				async checkSettings() {
					const latest = await readSetting(ctx.db, "scheduledBackups");
					if (!latest.enabled || latest.includePhotos !== settings.includePhotos) throw changed();
				},
			});
			const { backups } = await listPairs(ctx, dir, shutdown.signal);
			if (!backups.some((item) => item.name === name))
				throw new AppError("internal", scheduledFailure);
			// listPairs orders verified months newest first. A partial ZIP can still contain photos.
			const complete = backups.find((item) => item.hasPhotos && item.missingPhotos === 0);
			for (const item of backups.slice(3)) {
				if (item === complete) continue;
				await removePair(ctx, dir, item.name, lock.owned);
				removed.push(item.period);
			}
			result = { at, outcome: "ok", removed };
		} catch (error) {
			if (
				error instanceof AppError &&
				(error.details?.reason === "scheduled_backup_busy" ||
					error.details?.reason === "scheduled_backup_changed")
			)
				throw error;
			result = {
				at,
				outcome: "failed",
				message: scheduledFailure,
				removed,
				...failureReason(error, shutdown.signal),
				...(manual && { automaticFailureAt: automaticFailure(lastAttempt) }),
			};
			if (manual && result.code !== "internal") throw error;
			if (manual)
				throw new AppError("internal", scheduledFailure, {
					details: { reason: "scheduled_backup_failed" },
				});
		} finally {
			if (result) lastAttempt = result;
			if (lock && dir) {
				try {
					if (result && (await lock.owned())) {
						await saveAttempt(dir, result).catch(() =>
							ctx.log.warn("Could not save scheduled backup status"),
						);
					}
				} finally {
					await lock.release();
				}
			}
		}
	}

	function exclusive(task: () => Promise<void>, manual: boolean) {
		if (active || shutdown.signal.aborted)
			return manual ? Promise.reject(busy()) : Promise.resolve();
		active = task().finally(() => {
			active = undefined;
		});
		return active;
	}

	function run(manual = false, replace?: ScheduledReplacement) {
		return exclusive(() => withWork(ctx.db, "scheduled", () => attempt(manual, replace)), manual);
	}

	function remove(name: string) {
		return exclusive(async () => {
			const dir = await directory(ctx);
			if (!dir) throw notFound("Scheduled backup");
			const lock = await takeLock(ctx, dir);
			if (!lock) throw busy();
			try {
				await removePair(ctx, dir, name, lock.owned);
			} finally {
				await lock.release();
			}
		}, true);
	}

	async function start(initial = 10 * 60_000, interval = 60 * 60_000) {
		function schedule(delay: number) {
			nextCheckAt = new Date(ctx.now().getTime() + delay).toISOString();
			timer = setTimeout(() => {
				schedule(interval);
				void run().catch(() => ctx.log.warn("Could not check scheduled backups"));
			}, delay).unref();
		}
		schedule(initial);
		await exclusive(async () => {
			const dir = await directory(ctx);
			if (!dir) return;
			const lock = await takeLock(ctx, dir);
			if (!lock) return;
			try {
				await recoverPublications(ctx, dir, shutdown.signal);
			} finally {
				await lock.release();
			}
		}, false).catch(() => ctx.log.warn("Could not recover scheduled backups"));
	}
	async function stop() {
		clearTimeout(timer);
		nextCheckAt = undefined;
		shutdown.abort();
		await active?.catch(() => {});
	}
	ctx.onClose(stop);
	return { run, remove, start, stop, status };
}

const schedules = new WeakMap<AppContext, ReturnType<typeof createSchedule>>();
export function scheduledBackups(ctx: AppContext) {
	const existing = schedules.get(ctx);
	if (existing) return existing;
	const schedule = createSchedule(ctx);
	schedules.set(ctx, schedule);
	return schedule;
}
