import { AppError, badRequest } from "../../../shared/errors.ts";
import { checkCancelled } from "../../backup/format.ts";
import { sha256Hex } from "../../blobs/store.ts";
import type { AppContext } from "../../context.ts";
import type { Db } from "../../db/schema.ts";
import { inChunks, readTransaction } from "../../db/util.ts";
import { mergeDraftIntoPerson } from "../../domain/confirm.ts";
import { previewInSnapshot } from "../../domain/import.ts";
import { personWithSubstance } from "../../domain/person-edit.ts";
import { readSetting } from "../../domain/settings.ts";
import { inspectPhoto, MAX_INPUT_PIXELS, makeThumbnail } from "../../imaging/normalize.ts";
import { newContact } from "../draft.ts";
import { openWallet, type WalletArchive } from "./archive.ts";
import { WALLET } from "./limits.ts";
import { type Choices, mapWallet, type Picture } from "./map.ts";
import { parseWallet } from "./parse.ts";

function unreadable() {
	return new AppError("unsupported_media", "The file is not an image this server can read", {
		details: { reason: "wallet_image", limit: MAX_INPUT_PIXELS },
	});
}

async function inspect(read: Picture["read"], signal: AbortSignal): Promise<Picture> {
	checkCancelled(signal);
	const bytes = await read(signal);
	return {
		read,
		sha256: sha256Hex(bytes),
		orientation: await inspectPhoto(bytes).catch(() => {
			throw unreadable();
		}),
	};
}

async function plans(
	ctx: AppContext,
	archive: WalletArchive,
	choices: Choices,
	signal: AbortSignal,
) {
	const sources = parseWallet(archive.json, ctx.config.maxUploadBytes, archive.expandedBytes);
	const { defaultRegion } = await readSetting(ctx.db, "preferences");
	const files = new Map<string, Picture>();
	// Verify each distinct member once, even if several cards reference it.
	for (const [name, read] of archive.pictures) files.set(name, await inspect(read, signal));
	async function picture(name: string | undefined, embedded: Buffer | null) {
		if (embedded) return inspect(async () => embedded, signal);
		if (!name) return null;
		const picture = files.get(name.startsWith("images/") ? name : `images/${name}`);
		if (!picture)
			throw badRequest("Missing or invalid picture reference", { reason: "wallet_reference" });
		return picture;
	}
	const result = [];
	for (const entry of sources) {
		checkCancelled(signal);
		const original = await picture(entry.fields.originalImageFile, entry.original);
		const display = await picture(entry.fields.displayImageFile, entry.display);
		const plan = mapWallet(entry, original, display, ctx.config.timeZone, choices);
		// Only clean bounded input. A photo alone may be kept as a draft.
		const hasSubstance =
			plan.canImport &&
			!!personWithSubstance(
				mergeDraftIntoPerson(null, plan.draft, {
					cardId: null,
					isSelf: false,
					defaultRegion,
					aiTagKeys: new Set(),
				}).edit,
			);
		const reason =
			plan.reason ?? (!plan.pictures.front && !hasSubstance ? "wallet_empty_contact" : null);
		result.push({ ...plan, hasSubstance, reason, canImport: !reason });
	}
	return result;
}

type Plan = Awaited<ReturnType<typeof plans>>[number];

// A client key alone proves identity, never equality. Ordinary captures have
// no wallet provenance. Owner edits to draft_json cannot stand in for it.
async function captures(db: Db, plans: { identity: string }[]) {
	const matches = await inChunks(
		plans.map((p) => p.identity),
		(keys) =>
			db
				.selectFrom("capture_key as k")
				.leftJoin("card as c", "c.client_key", "k.client_key")
				.leftJoin("change_log as l", (join) =>
					join
						.onRef("l.entity_id", "=", "c.id")
						.on("l.entity_type", "=", "card")
						.on("l.action", "=", "create"),
				)
				.select(["k.client_key", "c.id", "l.after_json"])
				.where("k.client_key", "in", keys)
				.execute(),
	);
	return new Map(matches.map((row) => [row.client_key, row]));
}

function comparison(after: string | null, content: string) {
	if (after) {
		try {
			const stored: unknown = JSON.parse(after)?.walletContentDigest;
			if (typeof stored === "string") return stored === content ? "same" : "different";
		} catch {
			/* No usable creation provenance. */
		}
	}
	return "unknown";
}

function summarize(plans: Plan[], choices: Choices) {
	const summary = {
		total: plans.length,
		contactOnly: 0,
		croppedOnly: 0,
		enhanced: 0,
		emailDrafts: 0,
		longNotes: 0,
		blocked: 0,
	};
	const categories = new Map<string, number>();
	const unknown = new Map<string, number>();
	const rows = plans.map(({ pictures, enhanced, hasEmailDraft, ...plan }, i) => {
		if (!pictures.front) summary.contactOnly++;
		if (pictures.croppedOnly) summary.croppedOnly++;
		if (enhanced) summary.enhanced++;
		if (hasEmailDraft) summary.emailDrafts++;
		if (plan.longNote) summary.longNotes++;
		if (!plan.canImport) summary.blocked++;
		for (const key of plan.notImported) unknown.set(key, (unknown.get(key) ?? 0) + 1);
		for (const key of plan.tagNames) categories.set(key, (categories.get(key) ?? 0) + 1);
		return {
			...plan,
			position: i + 1,
			contactOnly: !pictures.front,
			pictures: {
				front: !!pictures.front,
				corners: pictures.corners,
				suppliedCrop: !!pictures.suppliedCrop,
				croppedOnly: pictures.croppedOnly,
				orientationIgnored: pictures.orientationIgnored,
				invalidCorners: pictures.invalidCorners,
			},
		};
	});
	return {
		rows,
		summary,
		requiresNoteChoice: summary.longNotes > 0 && !choices.longNotes,
		useCreationDate: choices.useCreationDate ?? false,
		longNotes: choices.longNotes ?? null,
		categories: [...categories].map(([name, count]) => ({
			name,
			count,
			selected: choices.categories === "all" || !!choices.categories?.has(name),
		})),
		notImported: [...unknown].map(([name, count]) => ({ name, count })),
	};
}

type Source = ReturnType<typeof summarize>;
export type WalletRow = Source["rows"][number];

export function suggested(
	row: WalletRow,
	possibleMatch: boolean,
): "new" | "draft" | "undecided" | null {
	if (!row.canImport || row.skip) return null;
	if (!row.hasSubstance) return "draft";
	if (!possibleMatch) return "new";
	return row.contactOnly ? "undecided" : "draft";
}

// Only file-derived rows are staged. Even the first response resolves current
// matches and file-wide counts in one short, read-only snapshot.
export function walletPage(
	db: Db,
	file: Source,
	offset = 0,
	size: number = WALLET.page,
	only?: "undecided" | ReadonlySet<number>,
) {
	return readTransaction(db, async (db) => {
		const end = offset + size;
		const keys = await captures(db, file.rows);
		const summary = { ...file.summary, new: 0, alreadyHere: 0, deleted: 0, undecided: 0 };
		const projection = file.rows.map(({ draft, problems, position }) => {
			const contact = newContact(position);
			// No oversized matching input reaches normalization, name permutations or SQL.
			if (!problems.some((p) => p.field !== "note" && !p.field.startsWith("tags")))
				contact.draft = draft;
			return contact;
		});
		// Only contact-only records can be undecided. Include them across the file for
		// the count, but look up picture matches only when displaying those rows.
		const selected = only && only !== "undecided" ? only : undefined;
		const selectedPage = selected ? new Set([...selected].slice(offset, end)) : undefined;
		const lookup = projection.filter(
			({ position }, i) =>
				file.rows[i]?.contactOnly ||
				(selectedPage ? selectedPage.has(position) : !only && i >= offset && i < end),
		);
		const contacts = await previewInSnapshot(db, lookup, projection);
		const byPosition = new Map(contacts.map((contact) => [contact.position, contact]));
		const rows = file.rows.flatMap((row, i) => {
			// Undated records can share a digest across picture and contact rows.
			const match = row.contactOnly ? undefined : keys.get(row.identity);
			const status = !match ? "new" : match.id ? "alreadyHere" : "deleted";
			summary[status]++;
			const contact = byPosition.get(row.position);
			if (!contact) return [];
			const suggestion =
				status === "new"
					? suggested(
							row,
							contact.candidates.length > 0 ||
								(contact.duplicatePosition !== null && contact.duplicatePosition < row.position),
						)
					: null;
			if (suggestion === "undecided") summary.undecided++;
			if (only === "undecided" && suggestion !== only) return [];
			const index = only ? summary.undecided - 1 : i;
			if (selectedPage ? !selectedPage.has(row.position) : index < offset || index >= end)
				return [];
			const { familyName, givenName, ...visible } = row;
			return {
				...visible,
				suggested: suggestion,
				status,
				cardId: match?.id ?? null,
				contentMatch: match?.id ? comparison(match.after_json, row.content) : null,
				candidates: contact.candidates,
				duplicatePosition: contact.duplicatePosition,
			};
		});
		const total = selected?.size ?? (only ? summary.undecided : summary.total);
		return { summary, rows, nextCursor: end < total ? String(end) : null };
	});
}

async function verified(picture: Picture, signal?: AbortSignal) {
	const bytes = await picture.read(signal);
	if (sha256Hex(bytes) !== picture.sha256)
		throw badRequest("Staged picture has changed", { reason: "wallet_picture_changed" });
	return bytes;
}

export type WalletSource = Awaited<ReturnType<typeof previewWallet>>;

export async function previewWallet(
	ctx: AppContext,
	path: string,
	filename: string,
	choices: Choices,
	signal: AbortSignal,
) {
	const archive = await openWallet(path, filename, ctx.config.maxUploadBytes, signal);
	try {
		const mapped = await plans(ctx, archive, choices, signal);
		const result = summarize(mapped, choices);
		checkCancelled(signal);
		return {
			...result,
			ignored: archive.ignored,
			ignoredCount: archive.ignoredCount,
			close: archive.close,
			async cardPictures(position: number) {
				const pictures = mapped[position - 1]?.pictures;
				if (!pictures?.front) throw new Error("Missing staged card");
				try {
					const front = await verified(pictures.front);
					const crop = pictures.suppliedCrop;
					return {
						front,
						corners: { front: pictures.corners ?? undefined },
						cropped: crop ? { front: await verified(crop) } : {},
					};
				} catch {
					// A changed ZIP member can fail its CRC before the digest check.
					throw badRequest("Staged picture has changed", { reason: "wallet_picture_changed" });
				}
			},
			async picture(position: number, signal: AbortSignal) {
				const pictures = mapped[position - 1]?.pictures;
				const picture = pictures?.suppliedCrop ?? pictures?.front;
				if (!picture)
					throw new AppError("not_found", "Picture not found", {
						details: { reason: "wallet_no_picture" },
					});
				const bytes = await verified(picture, signal);
				return makeThumbnail(bytes).catch(() => {
					throw unreadable();
				});
			},
		};
	} catch (error) {
		archive.close();
		throw error;
	}
}
