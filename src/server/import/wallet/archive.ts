import { readFile, stat } from "node:fs/promises";
import { openPromise, type ZipFile } from "yauzl";
import { AppError, badRequest } from "../../../shared/errors.ts";
import { checkCancelled } from "../../backup/format.ts";
import { chunks, inventory, locate, type Member, ZipError } from "../../backup/zip.ts";
import { checkSize, WALLET } from "./limits.ts";

export interface WalletArchive {
	json: Buffer;
	expandedBytes: number;
	ignored: string[];
	ignoredCount: number;
	pictures: Map<string, (signal?: AbortSignal) => Promise<Buffer>>;
	close(): void;
}

function archiveFailure(error: unknown) {
	if (error instanceof ZipError)
		return badRequest(error.message, { reason: `wallet_zip_${error.issue}`, ...error.facts });
	if (error instanceof AppError) return error;
	return badRequest("Invalid or damaged ZIP file", { reason: "wallet_zip_damaged" });
}

async function bytes(zip: ZipFile, member: Member, signal?: AbortSignal) {
	const result = Buffer.alloc(member.size);
	let offset = 0;
	try {
		for await (const chunk of chunks(zip, member, signal)) {
			chunk.copy(result, offset);
			offset += chunk.length;
		}
		return result;
	} catch (error) {
		throw archiveFailure(error);
	}
}

const image = /^images\/card-\d+(-display|-thumb)?\.(jpg|jpeg|png|webp)$/;
async function inspect(
	zip: ZipFile,
	maxPhoto: number,
	signal?: AbortSignal,
): Promise<WalletArchive> {
	const entries = new Map<string, Member>();
	let nameBytes = 0;
	const { expandedBytes } = await inventory(
		zip,
		WALLET.entries,
		WALLET.expanded,
		signal,
		async (entry, name) => {
			nameBytes += entry.fileNameRaw.length;
			checkSize(nameBytes, WALLET.nameBytes, "ZIP names");
			if (/(?:^|\/)\.(?:\/|$)|\/\/|\0/.test(name) || entry.externalFileAttributes >>> 28 === 10)
				throw badRequest("Invalid ZIP path or link", { reason: "wallet_zip_path" });
			if (!name.endsWith("/")) entries.set(name, await locate(zip, entry, true));
		},
	);
	const manifests = [...entries].filter(([name]) => /^(?:[^/]+\/)?data\.json$/.test(name));
	const [found, second] = manifests;
	if (!found || second)
		throw badRequest("Expected one data.json in the ZIP", {
			reason: "wallet_zip_manifest",
			count: manifests.length,
		});
	const [manifest, metadata] = found;
	const prefix = manifest.slice(0, -"data.json".length);
	const ignored: string[] = [];
	let ignoredCount = 0;
	const pictures: WalletArchive["pictures"] = new Map();
	checkSize(metadata.size, WALLET.json, "data.json");
	for (const [name, member] of entries) {
		if (!name.startsWith(prefix))
			throw badRequest("Expected one common ZIP folder", { reason: "wallet_zip_folder" });
		const relative = name.slice(prefix.length);
		if (relative === "data.json" || relative === "contacts.vcf") continue;
		const match = image.exec(relative);
		if (match) {
			checkSize(member.size, maxPhoto, "picture");
			if (match[1] !== "-thumb") pictures.set(relative, (signal) => bytes(zip, member, signal));
		} else {
			ignoredCount++;
			if (ignored.length < WALLET.ignored) ignored.push(name);
		}
	}
	return {
		json: await bytes(zip, metadata, signal),
		expandedBytes,
		ignored,
		ignoredCount,
		pictures,
		close: () => zip.close(),
	};
}

export async function openWallet(
	path: string,
	filename: string,
	maxPhoto: number,
	signal?: AbortSignal,
): Promise<WalletArchive> {
	checkCancelled(signal);
	if (/\.json$/i.test(filename)) {
		const { size } = await stat(path);
		checkSize(size, WALLET.json, "data.json");
		const json = await readFile(path, { signal });
		return {
			json,
			expandedBytes: json.length,
			ignored: [],
			ignoredCount: 0,
			pictures: new Map(),
			close() {},
		};
	}
	if (!/\.zip$/i.test(filename))
		throw new AppError("unsupported_media", "Send a .zip or .json file", {
			details: { reason: "wallet_extension" },
		});
	let zip: ZipFile | undefined;
	try {
		zip = await openPromise(path, { autoClose: false, strictFileNames: true });
		return await inspect(zip, maxPhoto, signal);
	} catch (error) {
		zip?.close();
		checkCancelled(signal);
		throw archiveFailure(error);
	}
}
