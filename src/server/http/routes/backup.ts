import { randomBytes } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { MIMEType } from "node:util";
import type { Hono } from "hono";
import {
	backupInspectionSchema,
	backupQuerySchema,
	restoreReportSchema,
	restoreRequestSchema,
} from "../../../shared/api.ts";
import { AppError, badRequest } from "../../../shared/errors.ts";
import { localDate } from "../../../shared/ids.ts";
import { openVerifiedBackup, requireEmpty } from "../../backup/index.ts";
import type { AppContext } from "../../context.ts";
import {
	restoreInstallationBackup,
	schemaVersion,
	writeInstallationBackup,
} from "../../domain/backup.ts";
import { type AppEnv, ownerOnly } from "../auth.ts";
import { allowSilentWork } from "../socket.ts";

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

function uploadBoundary(request: Request) {
	const type = request.headers.get("content-type") ?? "";
	const media = type.split(";")[0]?.trim().toLowerCase();
	if (media === "application/zip") return null;
	if (media !== "multipart/form-data")
		throw new AppError("unsupported_media", "Send a ZIP file or multipart/form-data");
	const boundary = new MIMEType(type).params.get("boundary");
	if (!boundary || !/^[\x20-\x7e]{1,70}$/.test(boundary))
		throw badRequest("Invalid multipart boundary");
	return boundary;
}

function tooLarge(maxBytes: number) {
	return new AppError("payload_too_large", "The backup upload exceeds the server limit", {
		details: { maxBytes },
	});
}

function limitedBody(request: Request, maxBytes: number) {
	if (!request.body) throw badRequest("A backup file is required");
	let size = 0;
	// Bind cancellation to the input too, in case the next chunk never arrives.
	return request.body.pipeThrough(
		new TransformStream<Uint8Array, Uint8Array>({
			transform(chunk, controller) {
				size += chunk.byteLength;
				if (size > maxBytes) throw tooLarge(maxBytes);
				controller.enqueue(chunk);
			},
		}),
		{ signal: request.signal },
	);
}

function isBackupPart(headers: string) {
	const disposition = /^content-disposition:[ \t]*form-data[ \t]*;(.*)$/im.exec(headers)?.[1];
	if (!disposition) throw badRequest("Missing form-data disposition");
	// Disposition parameters use the same quoting rules as media type parameters.
	return new MIMEType(`multipart/form-data;${disposition}`).params.get("name") === "backup";
}

// Request.formData() would hold the whole archive in memory. Keep only headers or the
// possible start of the next delimiter between chunks, and discard unrelated form fields.
async function* backupPart(body: AsyncIterable<Uint8Array>, boundary: string) {
	const marker = Buffer.from(`\r\n--${boundary}`);
	const maxHeader = 16 * 1024;
	let pending = Buffer.from("\r\n");
	let state: "first" | "headers" | "data" | "done" = "first";
	let selected = false;
	let found = false;
	for await (const chunk of body) {
		if (state === "done") continue;
		pending = Buffer.concat([pending, chunk]);
		while (true) {
			if (state === "headers") {
				const end = pending.indexOf("\r\n\r\n");
				if ((end < 0 ? pending.length : end) > maxHeader)
					throw badRequest("Multipart headers too large");
				if (end < 0) break;
				selected = isBackupPart(pending.toString("latin1", 0, end));
				if (selected && found) throw badRequest("Send only one backup file");
				found ||= selected;
				pending = pending.subarray(end + 4);
				state = "data";
			}
			const start = pending.indexOf(marker);
			if (start < 0 || pending.length < start + marker.length + 2) {
				const safe = start < 0 ? pending.length - marker.length + 1 : start;
				if (safe > 0) {
					if (state === "first") throw badRequest("Invalid multipart body");
					if (selected) yield pending.subarray(0, safe);
					pending = pending.subarray(safe);
				}
				break;
			}
			if (state === "first" && start !== 0) throw badRequest("Invalid multipart body");
			const end = start + marker.length;
			const suffix = pending.toString("latin1", end, end + 2);
			if (suffix !== "--" && suffix !== "\r\n") {
				// A boundary prefix inside binary data is still part of the ZIP.
				if (selected) yield pending.subarray(0, end);
				pending = pending.subarray(end);
				continue;
			}
			if (selected && start > 0) yield pending.subarray(0, start);
			pending = pending.subarray(end + 2);
			if (suffix === "--") {
				state = "done";
				break;
			}
			state = "headers";
		}
	}
	if (!found || state !== "done") throw badRequest("A complete backup field is required");
}

async function upload(ctx: AppContext, request: Request) {
	await requireEmpty(ctx.db, request.signal);
	const maxBytes = ctx.config.maxRestoreBytes;
	if (Number(request.headers.get("content-length")) > maxBytes) throw tooLarge(maxBytes);
	const boundary = uploadBoundary(request);
	const dir = await mkdtemp(join(tmpdir(), "my-network-restore-"));
	try {
		const path = join(dir, "backup.zip");
		const body = limitedBody(request, maxBytes);
		await pipeline(
			boundary === null ? body : backupPart(body, boundary),
			createWriteStream(path, { flags: "wx", mode: 0o600 }),
			{ signal: request.signal },
		);
		const archive = await openVerifiedBackup(path, request.signal, ctx.dialect);
		return {
			archive,
			async dispose() {
				archive.zip.close();
				await rm(dir, { recursive: true, force: true });
			},
		};
	} catch (error) {
		await rm(dir, { recursive: true, force: true });
		if (request.signal.aborted) throw badRequest("Backup upload cancelled");
		throw error;
	}
}

type Upload = Awaited<ReturnType<typeof upload>>;
const lifetime = 30 * 60 * 1000;

function inspectedUploads(ctx: AppContext) {
	const pending = new Map<string, { file: Upload; expires: number; timer: NodeJS.Timeout }>();
	let closed = false;

	// Claim synchronously, so a concurrent request or expiry cannot close a file in use.
	function take(id: string) {
		const entry = pending.get(id);
		if (entry) {
			pending.delete(id);
			clearTimeout(entry.timer);
		}
		return entry;
	}

	// Held uploads are removed when the server stops, before storage closes.
	ctx.onClose(async () => {
		closed = true;
		await Promise.all([...pending.keys()].map((id) => take(id)?.file.dispose()));
	});

	return {
		async inspect(request: Request) {
			const file = await upload(ctx, request);
			try {
				if (closed || request.signal.aborted) throw badRequest("Backup upload cancelled");
				const uploadId = randomBytes(16).toString("base64url");
				const expires = ctx.now().getTime() + lifetime;
				const latest = schemaVersion(ctx.dialect);
				const result = backupInspectionSchema.parse({
					...file.archive.manifest,
					...(file.archive.manifest.schemaVersion === latest ? {} : { upgradeTo: latest }),
					uploadId,
					expiresAt: new Date(expires).toISOString(),
				});
				const timer = setTimeout(() => {
					void take(uploadId)
						?.file.dispose()
						.catch((error) => ctx.log.error("Could not remove expired backup", { error }));
				}, lifetime).unref();
				pending.set(uploadId, { file, expires, timer });
				return result;
			} catch (error) {
				await file.dispose();
				throw error;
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
			if (entry && entry.expires > ctx.now().getTime()) return entry.file;
			await entry?.file.dispose();
			throw new AppError("not_found", "Backup upload not found or expired");
		},
	};
}

export function registerBackupRoutes(app: Hono<AppEnv>, ctx: AppContext) {
	const uploads = inspectedUploads(ctx);
	app.get("/api/backup", ownerOnly, (c) => {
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
		void writeInstallationBackup(ctx, output, { includePhotos: photos === "1", signal }).catch(
			(error) => {
				if (!signal.aborted) ctx.log.error("Backup download failed", { error });
				output.destroy(error);
			},
		);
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
