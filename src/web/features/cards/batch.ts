import { emptyRelationship, type Relationship } from "../../../shared/confirm.ts";
import {
	prepareUpload,
	QueueFull,
	UPLOAD_LIMIT,
	type Upload,
	type UploadQueue,
	uploadBody,
} from "../../data/uploads.ts";

export function carriedDetails(saved: Relationship): Relationship {
	return { ...emptyRelationship(), occasion: saved.occasion, receivedDate: saved.receivedDate };
}

type Reason = "notImage" | "unreadable" | "oversize" | "overLimit";
interface Exclusion {
	position: number;
	name: string;
	reason: Reason;
}
export interface Batch {
	maxBytes: number;
	accepted: { position: number; item: Upload; bytes: number }[];
	excluded: Exclusion[];
	queued: { position: number; name: string }[];
	failed: boolean;
}

// Let the browser encode the filename, type, key, fields and multipart
// delimiters. A zero-length File keeps the photo out of the measurement buffer.
async function requestBytes(item: Upload) {
	const { name, type, size } = item.front;
	const body = uploadBody({ ...item, front: new File([], name, { type }) });
	return size + (await new Response(body).blob()).size;
}

function fieldBytes(details: Relationship) {
	return new TextEncoder().encode(JSON.stringify(details)).length;
}

// Only the JSON field changes while typing. Keep the original candidates so
// shortening the occasion or clearing the date can make a front fit again.
export function withDetails(batch: Batch, details: Relationship): Batch {
	const extra = fieldBytes(carriedDetails(details)) - fieldBytes(emptyRelationship());
	const accepted: Batch["accepted"] = [];
	const excluded = [...batch.excluded];
	for (const row of batch.accepted) {
		if (row.bytes + extra > batch.maxBytes)
			excluded.push({ position: row.position, name: row.item.front.name, reason: "oversize" });
		else accepted.push(row);
	}
	return { ...batch, accepted, excluded };
}

export async function reviewFronts(
	files: readonly File[],
	waiting: number,
	maxBytes: number,
	readable: (file: File) => Promise<boolean>,
	signal?: AbortSignal,
): Promise<Batch> {
	const accepted: Batch["accepted"] = [];
	const excluded: Exclusion[] = [];
	// Keep the source positions even for repeated filenames. Decode one at a
	// time and stop opening files as soon as all available slots are taken.
	for (const [index, file] of files.entries()) {
		signal?.throwIfAborted();
		const position = index + 1;
		const exclude = (reason: Reason) => excluded.push({ position, name: file.name, reason });
		if (!file.type.startsWith("image/")) exclude("notImage");
		else if (waiting + accepted.length >= UPLOAD_LIMIT) exclude("overLimit");
		else {
			const item = prepareUpload({ front: file, relationship: emptyRelationship() });
			const bytes = await requestBytes(item);
			if (bytes > maxBytes) exclude("oversize");
			else if (!(await readable(file))) exclude("unreadable");
			else accepted.push({ position, item, bytes });
		}
	}
	return { maxBytes, accepted, excluded, queued: [], failed: false };
}

export async function queueFronts(
	batch: Batch,
	details: Relationship,
	queue: Pick<UploadQueue, "add">,
): Promise<Batch> {
	const queued = [...batch.queued];
	for (const [index, { position, item }] of batch.accepted.entries()) {
		try {
			await queue.add({ ...item, relationship: carriedDetails(details) });
			queued.push({ position, name: item.front.name });
		} catch (error) {
			const rest = batch.accepted.slice(index);
			if (!(error instanceof QueueFull)) return { ...batch, queued, accepted: rest, failed: true };
			// A second tab filled the queue during review. No automatic retry.
			const excluded = [...batch.excluded];
			for (const row of rest)
				excluded.push({ position: row.position, name: row.item.front.name, reason: "overLimit" });
			return { ...batch, queued, accepted: [], excluded, failed: false };
		}
	}
	return { ...batch, accepted: [], queued, failed: false };
}
