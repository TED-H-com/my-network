import { createWriteStream } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { MIMEType } from "node:util";
import { AppError, badRequest } from "../../shared/errors.ts";

interface Part {
	field: "backup" | "file";
	prefix?: string;
	filename?: string | null;
}
// Keep the native restore response unchanged while exposing a stable
// distinction between malformed fields to the preview route.
export class MultipartError extends AppError {
	readonly issue: string;
	readonly facts: Record<string, number>;
	constructor(message: string, issue: string, facts: Record<string, number> = {}) {
		super("bad_request", message);
		this.issue = issue;
		this.facts = facts;
	}
}
function uploadBoundary(request: Request) {
	const type = request.headers.get("content-type") ?? "";
	const media = type.split(";")[0]?.trim().toLowerCase();
	if (media === "application/zip") return null;
	if (media !== "multipart/form-data")
		throw new AppError("unsupported_media", "Send a ZIP file or multipart/form-data");
	const boundary = new MIMEType(type).params.get("boundary");
	if (!boundary || !/^[\x20-\x7e]{1,70}$/.test(boundary))
		throw new MultipartError("Invalid multipart boundary", "boundary", { limit: 70 });
	return boundary;
}

function tooLarge(maxBytes: number) {
	return new AppError("payload_too_large", "The backup upload exceeds the server limit", {
		details: { maxBytes },
	});
}

export function limitedBody(request: Request, maxBytes: number, signal = request.signal) {
	if (!request.body) throw new MultipartError("A backup file is required", "missing");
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
		{ signal },
	);
}

function partParams(headers: string) {
	const disposition = /^content-disposition:[ \t]*form-data[ \t]*;(.*)$/im.exec(headers)?.[1];
	if (!disposition) throw new MultipartError("Missing form-data disposition", "disposition");
	// Disposition parameters use the same quoting rules as media type parameters.
	return new MIMEType(`multipart/form-data;${disposition}`).params;
}

// Request.formData() would hold the whole archive in memory. Keep only headers or the
// possible start of the next delimiter between chunks, and discard unrelated form fields.
async function* filePart(body: AsyncIterable<Uint8Array>, boundary: string, part: Part) {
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
					throw new MultipartError("Multipart headers too large", "headers", { limit: maxHeader });
				if (end < 0) break;
				const params = partParams(pending.toString("latin1", 0, end));
				selected = params.get("name") === part.field;
				if (selected) part.filename = params.get("filename");
				if (selected && found)
					throw new MultipartError("Send only one backup file", "multiple", { limit: 1 });
				found ||= selected;
				pending = pending.subarray(end + 4);
				state = "data";
			}
			const start = pending.indexOf(marker);
			if (start < 0 || pending.length < start + marker.length + 2) {
				const safe = start < 0 ? pending.length - marker.length + 1 : start;
				if (safe > 0) {
					if (state === "first") throw new MultipartError("Invalid multipart body", "body");
					if (selected) yield pending.subarray(0, safe);
					pending = pending.subarray(safe);
				}
				break;
			}
			if (state === "first" && start !== 0)
				throw new MultipartError("Invalid multipart body", "body");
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
	if (!found || state !== "done")
		throw new MultipartError(`A complete ${part.field} field is required`, "incomplete");
}

export async function stageUpload(
	request: Request,
	signal: AbortSignal,
	maxBytes: number,
	part: Part,
) {
	if (Number(request.headers.get("content-length")) > maxBytes) throw tooLarge(maxBytes);
	const boundary = uploadBoundary(request);
	if (boundary === null && part.field !== "backup")
		throw new AppError("unsupported_media", "Send multipart/form-data");
	const dir = await mkdtemp(part.prefix ?? join(tmpdir(), "my-network-restore-"));
	const dispose = () => rm(dir, { recursive: true, force: true });
	try {
		const path = join(dir, part.field === "backup" ? "backup.zip" : "upload");
		const body = limitedBody(request, maxBytes, signal);
		await pipeline(
			boundary === null ? body : filePart(body, boundary, part),
			createWriteStream(path, { flags: "wx", mode: 0o600 }),
			{ signal },
		);
		return { path, filename: part.filename, dispose };
	} catch (error) {
		await dispose();
		if (signal.aborted) throw badRequest("Backup upload cancelled");
		throw error;
	}
}
