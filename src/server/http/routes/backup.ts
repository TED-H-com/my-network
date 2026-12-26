import { createWriteStream } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { MIMEType } from "node:util";
import type { Hono } from "hono";
import {
	backupManifestSchema,
	backupQuerySchema,
	restoreReportSchema,
} from "../../../shared/api.ts";
import { AppError, badRequest } from "../../../shared/errors.ts";
import { localDate } from "../../../shared/ids.ts";
import { readBackupManifest, verifyBackup } from "../../backup/index.ts";
import type { AppContext } from "../../context.ts";
import { restoreInstallationBackup, writeInstallationBackup } from "../../domain/backup.ts";
import { type AppEnv, ownerOnly } from "../auth.ts";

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

async function withUpload<T>(
	request: Request,
	maxBytes: number,
	processFile: (path: string) => Promise<T>,
) {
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
		return await processFile(path);
	} catch (error) {
		if (request.signal.aborted) throw badRequest("Backup upload cancelled");
		throw error;
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

export function registerBackupRoutes(app: Hono<AppEnv>, ctx: AppContext) {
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
		output.once("close", () => {
			if (!output.writableFinished) cancelled.abort();
		});
		const body = Readable.toWeb(output, {
			strategy: new ByteLengthQueuingStrategy({ highWaterMark: output.readableHighWaterMark }),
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
		const report = await withUpload(c.req.raw, ctx.config.maxRestoreBytes, (path) =>
			restoreInstallationBackup(ctx, path, { signal: c.req.raw.signal }),
		);
		return c.json(restoreReportSchema.parse(report));
	});

	app.post("/api/backup/inspect", ownerOnly, async (c) => {
		const manifest = await withUpload(c.req.raw, ctx.config.maxRestoreBytes, async (path) => {
			await verifyBackup(path);
			return readBackupManifest(path);
		});
		return c.json(backupManifestSchema.parse(manifest));
	});
}
