import { AppError, badRequest, notFound } from "../../shared/errors.ts";
import { localDate } from "../../shared/ids.ts";
import {
	type ScheduledInput,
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

function failureReason(error: unknown, signal: AbortSignal) {
	if (signal.aborted) return "stopped";
	return diskFull(error) ? "no_space" : "failed";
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

	async function status(): Promise<ScheduledStatus> {
		const settings = await readSetting(ctx.db, "scheduledBackups");
		const dir = await directory(ctx);
		await loadAttempt(dir);
		return {
			...settings,
			backups: dir ? await listPairs(dir) : [],
			...(lastAttempt && { lastAttempt: scheduledAttempt.parse(lastAttempt) }),
			...(nextCheckAt && { nextCheckAt }),
		};
	}

	async function attempt(manual: boolean) {
		const settings = await readSetting(ctx.db, "scheduledBackups");
		if (!settings.enabled) {
			if (manual)
				throw new AppError("not_configured", "Scheduled backups are off.", {
					details: { reason: "scheduled_backup_off" },
				});
			return;
		}
		const now = ctx.now();
		const name = `my-network-${localDate(ctx.config.timeZone, now).slice(0, 7)}.zip`;
		const at = now.toISOString();
		const removed: string[] = [];
		let result: StoredAttempt | undefined;
		let dir: string | undefined;
		let lock: Awaited<ReturnType<typeof takeLock>>;
		try {
			await loadAttempt(await directory(ctx));
			const failedAt = automaticFailure(lastAttempt);
			if (!manual && failedAt && now.getTime() - Date.parse(failedAt) < 24 * 60 * 60_000) return;
			dir = await directory(ctx, true);
			if (!dir) throw new AppError("internal", scheduledFailure);
			lock = await takeLock(ctx, dir);
			if (!lock) {
				if (manual) throw busy();
				return;
			}
			if (!manual && (await pair(dir, name))) return;
			await writePair(ctx, dir, name, settings.includePhotos, shutdown.signal, lock.owned);
			for (const item of (await listPairs(dir)).slice(3)) {
				await removePair(dir, item.name);
				removed.push(item.period);
			}
			result = { at, outcome: "ok", removed };
		} catch (error) {
			if (error instanceof AppError && error.details?.reason === "scheduled_backup_busy")
				throw error;
			result = {
				at,
				outcome: "failed",
				code: "internal",
				message: scheduledFailure,
				removed,
				reason: failureReason(error, shutdown.signal),
				...(manual && { automaticFailureAt: automaticFailure(lastAttempt) }),
			};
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

	function run(manual = false) {
		return exclusive(() => withWork(ctx.db, "scheduled", () => attempt(manual)), manual);
	}

	function remove(name: string) {
		return exclusive(async () => {
			const dir = await directory(ctx);
			if (!dir || !(await pair(dir, name))) throw notFound("Scheduled backup");
			const lock = await takeLock(ctx, dir);
			if (!lock) throw busy();
			try {
				await removePair(dir, name);
			} finally {
				await lock.release();
			}
		}, true);
	}

	function start(initial = 10 * 60_000, interval = 60 * 60_000) {
		function schedule(delay: number) {
			nextCheckAt = new Date(ctx.now().getTime() + delay).toISOString();
			timer = setTimeout(() => {
				schedule(interval);
				void run().catch(() => ctx.log.warn("Could not check scheduled backups"));
			}, delay).unref();
		}
		schedule(initial);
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
