import { z } from "zod";
import { bytesToBase64 } from "../../../src/shared/encoding.ts";
import { AppError, badRequest } from "../../../src/shared/errors.ts";
import { contactSchema, type LocalContact, type LocalRole, roleSchema } from "./contacts.ts";

const table = "contacts";
function open() {
	return new Promise<IDBDatabase>((resolve, reject) => {
		const request = indexedDB.open("my-network.web", 1);
		request.onupgradeneeded = () => request.result.createObjectStore(table, { keyPath: "id" });
		request.onerror = () => reject(request.error);
		request.onsuccess = () => resolve(request.result);
	});
}

// Await the transaction commit, not the success of an individual request. A late
// storage quota error must leave the editor and the previous contact intact.
async function transaction<T>(
	mode: IDBTransactionMode,
	initial: T,
	work: (store: IDBObjectStore, done: (value: T) => void) => void,
) {
	const db = await open();
	try {
		return await new Promise<T>((resolve, reject) => {
			let value = initial;
			const tx = db.transaction(table, mode);
			tx.oncomplete = () => resolve(value);
			tx.onabort = () =>
				reject(tx.error ?? new AppError("conflict", "Contact was changed in another tab"));
			try {
				work(tx.objectStore(table), (v) => {
					value = v;
				});
			} catch (error) {
				tx.abort();
				reject(error);
			}
		});
	} finally {
		db.close();
	}
}

type ImageData = Blob | ArrayBuffer | null;
type StoredRole = Omit<LocalRole, "photo" | "back"> & { photo: ImageData; back: ImageData };
type Stored = Omit<LocalContact, "roles"> & { roles: StoredRole[] };

function fromStorage(contact: Stored): LocalContact {
	const image = (data: ImageData) =>
		data instanceof ArrayBuffer ? new Blob([data], { type: "image/jpeg" }) : data;
	return {
		...contact,
		roles: contact.roles.map((role) => ({
			...role,
			photo: image(role.photo),
			back: image(role.back),
		})),
	};
}

// Some WebKit profiles accept IndexedDB records but fail at commit for Blobs.
// Retry only those storage errors, in a fresh transaction with the same IDs
// and revision checks. Prepare bytes first so the transaction cannot go idle.
let useBytes = false;
async function saveImages<T>(contacts: LocalContact[], commit: (rows: Stored[]) => Promise<T>) {
	if (!contacts.some((p) => p.roles.some((r) => r.photo || r.back))) return commit(contacts);
	if (!useBytes) {
		try {
			return await commit(contacts);
		} catch (error) {
			if (
				!(error instanceof DOMException) ||
				!["UnknownError", "DataCloneError"].includes(error.name)
			)
				throw error;
		}
	}
	const rows: Stored[] = [];
	for (const contact of contacts) {
		const roles: StoredRole[] = [];
		for (const role of contact.roles)
			roles.push({
				...role,
				photo: (await role.photo?.arrayBuffer()) ?? null,
				back: (await role.back?.arrayBuffer()) ?? null,
			});
		rows.push({ ...contact, roles });
	}
	const result = await commit(rows);
	useBytes = true;
	return result;
}

export function listContacts() {
	return transaction<LocalContact[]>("readonly", [], (store, done) => {
		const request = store.getAll();
		request.onsuccess = () => {
			const rows: Stored[] = request.result;
			done(
				rows
					.map(fromStorage)
					.sort(
						(a, b) => Number(b.isSelf) - Number(a.isSelf) || b.updated.localeCompare(a.updated),
					),
			);
		};
	});
}

export function changeContact(contact: LocalContact, action: "create" | "update" | "delete") {
	const next = { ...contact, revision: crypto.randomUUID(), updated: new Date().toISOString() };
	return saveImages(action === "delete" ? [] : [next], ([stored]) =>
		transaction("readwrite", next, (store) => {
			if (action === "create") {
				store.add(stored);
				return;
			}
			const current = store.get(contact.id);
			current.onsuccess = () => {
				if (current.result?.revision !== contact.revision) store.transaction.abort();
				else if (action === "delete") store.delete(contact.id);
				else store.put(stored);
			};
		}),
	);
}

export function restoreContacts(contacts: LocalContact[]) {
	return saveImages(contacts, (rows) =>
		transaction("readwrite", 0, (store, done) => {
			const request = store.getAllKeys();
			request.onsuccess = () => {
				const existing = new Set(request.result);
				let added = 0;
				for (const contact of rows) {
					if (existing.has(contact.id)) continue;
					store.add(contact);
					added++;
				}
				done(added);
			};
		}),
	);
}

// One record at a time prevents a large collection of photos from becoming a single
// enormous JS string. The header count also catches truncated backup downloads.
const marker = "my-network-web-1";
export async function makeBackup(contacts: LocalContact[]) {
	const parts: BlobPart[] = [JSON.stringify({ format: marker, count: contacts.length }), "\n"];
	for (const contact of contacts) {
		const roles = [];
		for (const role of contact.roles) {
			roles.push({
				...role,
				back: role.back ? bytesToBase64(new Uint8Array(await role.back.arrayBuffer())) : null,
				photo: role.photo ? bytesToBase64(new Uint8Array(await role.photo.arrayBuffer())) : null,
			});
		}
		parts.push(new Blob([JSON.stringify({ ...contact, roles }), "\n"]));
	}
	return new Blob(parts, { type: "application/x-ndjson" });
}

const header = z.strictObject({ format: z.literal(marker), count: z.int().min(1) });
const entry = z.looseObject({
	roles: z
		.array(
			roleSchema.extend({
				back: z.string().max(4_000_000).nullable().default(null),
				photo: z.string().max(4_000_000).nullable(),
			}),
		)
		.min(1)
		.max(100),
});
function photo(data: string | null) {
	if (data === null) return null;
	const decoded = atob(data);
	if (!decoded.startsWith("\xff\xd8\xff") || !decoded.endsWith("\xff\xd9"))
		throw badRequest("Expected a JPEG");
	return new Blob([Uint8Array.from(decoded, (ch) => ch.charCodeAt(0))], { type: "image/jpeg" });
}
export async function readBackup(file: Blob) {
	const rows: LocalContact[] = [];
	const ids = new Set<string>();
	let count: number | undefined;
	let pending = "";
	const stream = file
		.stream()
		.pipeThrough(new TextDecoderStream("utf-8", { fatal: true }))
		.getReader();
	try {
		while (true) {
			const { value, done } = await stream.read();
			const lines = (pending + (value ?? "")).split("\n");
			pending = done ? "" : (lines.pop() ?? "");
			for (const line of lines) {
				if (!line.trim()) continue;
				const value: unknown = JSON.parse(line);
				if (count === undefined) {
					count = header.parse(value).count;
					continue;
				}
				const json = entry.parse(value);
				const row = contactSchema.parse({
					...json,
					roles: json.roles.map((r) => ({ ...r, photo: photo(r.photo), back: photo(r.back) })),
				});
				if (ids.has(row.id) || ids.size >= count)
					throw badRequest("Duplicate or unexpected contact");
				ids.add(row.id);
				rows.push(row);
			}
			if (done) break;
		}
	} finally {
		await stream.cancel();
	}
	if (rows.length !== count) throw badRequest("Incomplete backup");
	return rows;
}
