import type { CardImage, CardList, CardSummary, PageQuery } from "../../shared/api.ts";
import { AppError } from "../../shared/errors.ts";
import { quadSchema } from "../../shared/geometry.ts";
import { newId, nowIso } from "../../shared/ids.ts";
import type { CardSide } from "../../shared/vocab.ts";
import { saveBlob } from "../blobs/blobs.ts";
import type { AppContext } from "../context.ts";
import type { CardImageTable, CardTable, Queryable } from "../db/schema.ts";
import { makeThumbnail, normalizePhoto } from "../imaging/normalize.ts";

export interface NewCardInput {
	front: Uint8Array;
	back?: Uint8Array;
}

/**
 * Creates a draft card from the photos of its sides.
 *
 * The photos are decoded and re-encoded before anything is written, so a file that is not an image
 * fails the whole request and leaves nothing behind.
 */
export async function createCard(ctx: AppContext, input: NewCardInput): Promise<CardSummary> {
	const sides: Array<{ side: CardSide; bytes: Uint8Array }> = [
		{ side: "front", bytes: input.front },
	];
	if (input.back !== undefined) sides.push({ side: "back", bytes: input.back });

	const prepared = await Promise.all(
		sides.map(async ({ side, bytes }) => {
			const original = await normalizePhoto(bytes);
			const thumb = await makeThumbnail(original.bytes);
			return { side, original, thumb };
		}),
	);

	// Bytes are stored before the transaction opens, so the database is never held locked during
	// file or network I/O. A failure after this point leaves only unreferenced blobs behind.
	const stored: Array<{
		side: CardSide;
		originalSha: string;
		thumbSha: string;
		width: number;
		height: number;
	}> = [];
	for (const { side, original, thumb } of prepared) {
		stored.push({
			side,
			originalSha: await saveBlob(ctx, ctx.db, original),
			thumbSha: await saveBlob(ctx, ctx.db, thumb),
			width: original.width,
			height: original.height,
		});
	}

	const cardId = newId();
	const at = nowIso(ctx.now());

	await ctx.db.transaction().execute(async (tx) => {
		await tx
			.insertInto("card")
			.values({
				id: cardId,
				person_id: null,
				status: "draft",
				received_date: null,
				occasion: "",
				introducer_text: "",
				introducer_person_id: null,
				note: "",
				process_status: "queued",
				process_error: "",
				extraction_status: "pending",
				extraction_provider: "",
				extraction_model: "",
				extraction_error: "",
				extraction_json: null,
				draft_json: null,
				created_at: at,
				updated_at: at,
				confirmed_at: null,
			})
			.execute();

		for (const image of stored) {
			await tx
				.insertInto("card_image")
				.values({
					id: newId(),
					card_id: cardId,
					side: image.side,
					original_sha: image.originalSha,
					cropped_sha: null,
					thumb_sha: image.thumbSha,
					crop_quad_json: null,
					crop_method: "",
					rotation: 0,
					original_width: image.width,
					original_height: image.height,
					created_at: at,
					updated_at: at,
				})
				.execute();
		}
	});

	return getCard(ctx.db, cardId);
}

export async function getCard(db: Queryable, id: string): Promise<CardSummary> {
	const card = await db.selectFrom("card").selectAll().where("id", "=", id).executeTakeFirst();
	if (card === undefined) throw new AppError("not_found", "Card not found");
	const images = await db.selectFrom("card_image").selectAll().where("card_id", "=", id).execute();
	return toCardSummary(card, images);
}

/** Cards, newest first. Ids are time-ordered, so the id is both the sort key and the cursor. */
export async function listCards(db: Queryable, query: PageQuery): Promise<CardList> {
	let select = db.selectFrom("card").selectAll().where("status", "!=", "archived");
	if (query.cursor !== undefined) select = select.where("id", "<", query.cursor);
	const rows = await select
		.orderBy("id", "desc")
		.limit(query.limit + 1)
		.execute();

	const page = rows.slice(0, query.limit);
	const images =
		page.length === 0
			? []
			: await db
					.selectFrom("card_image")
					.selectAll()
					.where(
						"card_id",
						"in",
						page.map((card) => card.id),
					)
					.execute();
	const bySide = new Map<string, CardImageTable[]>();
	for (const image of images) {
		const list = bySide.get(image.card_id);
		if (list === undefined) bySide.set(image.card_id, [image]);
		else list.push(image);
	}

	return {
		items: page.map((card) => toCardSummary(card, bySide.get(card.id) ?? [])),
		nextCursor: rows.length > query.limit ? (page.at(-1)?.id ?? null) : null,
	};
}

const SIDE_ORDER: Record<CardSide, number> = { front: 0, back: 1 };

export function toCardSummary(card: CardTable, images: CardImageTable[]): CardSummary {
	return {
		id: card.id,
		status: card.status,
		extractionStatus: card.extraction_status,
		personId: card.person_id,
		receivedDate: card.received_date,
		createdAt: card.created_at,
		images: [...images].sort((a, b) => SIDE_ORDER[a.side] - SIDE_ORDER[b.side]).map(toCardImage),
	};
}

export function toCardImage(row: CardImageTable): CardImage {
	const parsedQuad =
		row.crop_quad_json === null ? null : quadSchema.safeParse(JSON.parse(row.crop_quad_json));
	return {
		id: row.id,
		side: row.side,
		originalSha: row.original_sha,
		croppedSha: row.cropped_sha,
		thumbSha: row.thumb_sha,
		width: row.original_width,
		height: row.original_height,
		quad: parsedQuad?.success === true ? parsedQuad.data : null,
		cropMethod: row.crop_method,
		rotation: row.rotation,
	};
}
