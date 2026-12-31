import { randomBytes } from "node:crypto";
import { PassThrough, Readable } from "node:stream";
import type { Hono } from "hono";
import {
	backupInspectionSchema,
	backupQuerySchema,
	jsonTextSchema,
	restoreReportSchema,
	restoreRequestSchema,
} from "../../../shared/api.ts";
import { AppError, badRequest } from "../../../shared/errors.ts";
import { localDate } from "../../../shared/ids.ts";
import { scheduledInput, scheduledRun } from "../../../shared/scheduled-backups.ts";
import { openVerifiedBackup, requireEmpty } from "../../backup/index.ts";
import type { AppContext } from "../../context.ts";
import {
	preflightInstallationBackup,
	restoreInstallationBackup,
	schemaVersion,
	writeInstallationBackup,
} from "../../domain/backup.ts";
import { configureSchedule, scheduledBackups } from "../../domain/scheduled-backups.ts";
import { download } from "../../domain/scheduled-files.ts";
import { type AppEnv, ownerOnly, rejectCrossSite } from "../auth.ts";
import { allowSilentWork } from "../socket.ts";
import { limitedBody, stageUpload } from "../upload.ts";

function filename(ctx: AppContext) {
	const date = ctx.now();
	const { timeZone } = ctx.config;
	const day = localDate(timeZone, date).replaceAll("-", "");
	const time = new Intl.DateTimeFormat("en-GB", {
		timeZone,
		hour: "2-digit",
		minute: "2-digit",
		hourCycle: "h23",
	})
		.format(date)
		.replace(":", "");
	return `my-network-backup-${day}-${time}.zip`;
}

async function upload(ctx: AppContext, request: Request, signal = request.signal) {
	await requireEmpty(ctx.db, signal);
	const maxBytes = ctx.config.maxRestoreBytes;
	const staged = await stageUpload(request, signal, maxBytes, { field: "backup" });
	try {
		const archive = await openVerifiedBackup(staged.path, signal, ctx.dialect, maxBytes);
		return {
			archive,
			async dispose() {
				archive.zip.close();
				await staged.dispose();
			},
		};
	} catch (error) {
		await staged.dispose();
		if (signal.aborted) throw badRequest("Backup upload cancelled");
		throw error;
	}
}

type Upload = Awaited<ReturnType<typeof upload>>;
const lifetime = 30 * 60 * 1000;

function inspectedUploads(ctx: AppContext) {
	const shutdown = new AbortController();
	let active: Promise<unknown> | undefined;
	let held: { id: string; file: Upload; expires: number } | undefined;
	let timer: NodeJS.Timeout | undefined;
	let expiring: Promise<void> | undefined;
	// Keep only the id and original deadline for a replaced upload, so even an
	// older tab can explain why it needs to inspect again. No file or timer per id.
	const replaced = new Map<string, number>();

	// Claim synchronously, so a concurrent request or expiry cannot close a file in use.
	function take(id: string) {
		if (held?.id !== id) return;
		const entry = held;
		held = undefined;
		return entry;
	}

	// One deadline covers the latest upload and all earlier ids, even if
	// the latest file has already been claimed.
	function expire() {
		replaced.clear();
		if (held) {
			expiring = take(held.id)
				?.file.dispose()
				.catch((error) => ctx.log.error("Could not remove expired backup", { error }));
		}
	}

	async function inspect(request: Request) {
		const signal = AbortSignal.any([request.signal, shutdown.signal]);
		const file = await upload(ctx, request, signal);
		try {
			if (signal.aborted) throw badRequest("Backup upload cancelled");
			const uploadId = randomBytes(16).toString("base64url");
			const now = ctx.now().getTime();
			const expires = now + lifetime;
			const latest = schemaVersion(ctx.dialect);
			const result = backupInspectionSchema.parse({
				...file.archive.manifest,
				...(file.archive.manifest.schemaVersion === latest ? {} : { upgradeTo: latest }),
				uploadId,
				expiresAt: new Date(expires).toISOString(),
			});
			for (const [id, deadline] of replaced) {
				if (deadline > now) break;
				replaced.delete(id);
			}
			const previous = held;
			clearTimeout(timer);
			timer = setTimeout(expire, lifetime).unref();
			held = { id: uploadId, file, expires };
			if (previous) {
				replaced.set(previous.id, previous.expires);
				await previous.file
					.dispose()
					.catch((error) => ctx.log.error("Could not remove replaced backup", { error }));
			}
			return result;
		} catch (error) {
			await file.dispose();
			throw error;
		}
	}

	// Stop even a stalled request body and wait for its cleanup before storage closes.
	ctx.onClose(async () => {
		shutdown.abort();
		clearTimeout(timer);
		await Promise.allSettled([active, expiring]);
		replaced.clear();
		if (held) await take(held.id)?.file.dispose();
	});

	return {
		async inspect(request: Request) {
			if (shutdown.signal.aborted) throw badRequest("Backup upload cancelled");
			if (active)
				throw new AppError(
					"conflict",
					"Another backup inspection is in progress. Try again when it finishes.",
					{
						details: { reason: "backup_inspection_busy" },
					},
				);
			const task = inspect(request);
			active = task;
			try {
				return await task;
			} finally {
				active = undefined;
			}
		},
		async claim(request: Request) {
			// Only a short JSON identifier belongs here, even on a server allowing large ZIPs.
			const body = limitedBody(request, 4096);
			let value: unknown;
			try {
				value = await new Response(body).json();
			} catch (error) {
				if (error instanceof AppError) throw error;
				throw badRequest("Invalid restore request");
			}
			const { uploadId } = restoreRequestSchema.parse(value);
			const entry = take(uploadId);
			const now = ctx.now().getTime();
			if (entry && entry.expires > now) return entry.file;
			const deadline = replaced.get(uploadId);
			if (deadline !== undefined && deadline > now) {
				throw new AppError(
					"not_found",
					"A newer inspection replaced this upload. Inspect the backup again.",
					{
						details: { reason: "backup_replaced" },
					},
				);
			}
			await entry?.file.dispose();
			throw new AppError("not_found", "Backup upload not found or expired");
		},
	};
}

const inspections = new WeakMap<AppContext, ReturnType<typeof inspectedUploads>>();

export function registerBackupRoutes(app: Hono<AppEnv>, ctx: AppContext) {
	const schedule = scheduledBackups(ctx);
	const settings = "/api/settings/scheduled-backups";
	app.get(settings, rejectCrossSite, ownerOnly, async (c) => {
		// Checking whole archives before responding can exceed the socket idle timeout.
		allowSilentWork(c);
		c.header("Cache-Control", "no-store");
		return c.json(await schedule.status());
	});
	app.put(settings, ownerOnly, async (c) => {
		await configureSchedule(ctx, scheduledInput.parse(jsonTextSchema.parse(await c.req.text())));
		allowSilentWork(c);
		return c.json(await schedule.status());
	});
	app.post(`${settings}/run`, ownerOnly, async (c) => {
		const body = await c.req.text();
		const { replace } = scheduledRun.parse(body ? jsonTextSchema.parse(body) : {});
		allowSilentWork(c);
		await schedule.run(true, replace);
		return c.json(await schedule.status());
	});
	app.get("/api/backup/scheduled/:name", rejectCrossSite, ownerOnly, async (c) => {
		const name = c.req.param("name");
		allowSilentWork(c);
		const file = await download(ctx, name);
		const headers = {
			"Content-Type": "application/zip",
			"Content-Disposition": `attachment; filename="${name}"`,
			"Cache-Control": "no-store",
		};
		if (c.req.method === "HEAD") {
			await file.close();
			return new Response(null, { headers });
		}
		const stream = file.createReadStream({ start: 0 });
		return new Response(
			Readable.toWeb(stream, {
				strategy: new ByteLengthQueuingStrategy({ highWaterMark: stream.readableHighWaterMark }),
			}) as ReadableStream<Uint8Array>,
			{ headers },
		);
	});
	app.delete("/api/backup/scheduled/:name", ownerOnly, async (c) => {
		allowSilentWork(c);
		await schedule.remove(c.req.param("name"));
		return c.body(null, 204);
	});
	const uploads = inspections.get(ctx) ?? inspectedUploads(ctx);
	inspections.set(ctx, uploads);
	app.get("/api/backup/preflight", rejectCrossSite, ownerOnly, async (c) => {
		c.header("Cache-Control", "no-store");
		const { photos } = backupQuerySchema.parse(c.req.query());
		allowSilentWork(c);
		await preflightInstallationBackup(ctx, {
			includePhotos: photos === "1",
			signal: c.req.raw.signal,
		});
		return c.body(null, 204);
	});
	app.get("/api/backup", rejectCrossSite, ownerOnly, async (c) => {
		const { photos } = backupQuerySchema.parse(c.req.query());
		const headers = {
			"Content-Type": "application/zip",
			"Content-Disposition": `attachment; filename="${filename(ctx)}"`,
			"Cache-Control": "no-store",
		};
		if (c.req.method === "HEAD") return new Response(null, { headers });
		const output = new PassThrough();
		const cancelled = new AbortController();
		const signal = AbortSignal.any([c.req.raw.signal, cancelled.signal]);
		// The sweep, snapshot and first trial compression can exceed the idle timeout.
		allowSilentWork(c);
		// Wait for the first ZIP bytes or the writer's original preflight error.
		const writing = writeInstallationBackup(ctx, output, { includePhotos: photos === "1", signal });
		await Promise.race([new Promise<void>((resolve) => output.once("readable", resolve)), writing]);
		const reader = Readable.toWeb(output, {
			strategy: new ByteLengthQueuingStrategy({ highWaterMark: output.readableHighWaterMark }),
		}).getReader();
		const body = new ReadableStream<Uint8Array>({
			async pull(controller) {
				const next = await reader.read();
				if (next.done) controller.close();
				else controller.enqueue(next.value);
			},
			cancel(reason) {
				cancelled.abort();
				return reader.cancel(reason);
			},
		});
		void writing.catch((error) => {
			if (!signal.aborted) ctx.log.error("Backup download failed", { error });
			output.destroy(error);
		});
		return new Response(body, { headers });
	});

	app.post("/api/backup/restore", ownerOnly, async (c) => {
		allowSilentWork(c);
		const request = c.req.raw;
		const json =
			request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ===
			"application/json";
		const file = json ? await uploads.claim(request) : await upload(ctx, request);
		try {
			const report = await restoreInstallationBackup(ctx, file.archive, { signal: request.signal });
			return c.json(restoreReportSchema.parse(report));
		} finally {
			await file.dispose();
		}
	});

	app.post("/api/backup/inspect", ownerOnly, async (c) => {
		allowSilentWork(c);
		c.header("Cache-Control", "no-store");
		return c.json(await uploads.inspect(c.req.raw));
	});
}
