import type { CardSheetQuery, CardSvgQuery, ScanSheetQuery, SelfCards } from "../../shared/api.ts";
import { CARD_SIZES_MM } from "../../shared/card-sizes.ts";
import { notFound } from "../../shared/errors.ts";
import type { PersonDetail } from "../../shared/model.ts";
import type { AppContext } from "../context.ts";
import type { ExportLanguage } from "../export/labels.ts";
import { cardSvgToPng } from "../print/card-png.ts";
import {
	digitalCardOf as makeCard,
	renderDigitalCard,
	roleOf,
	roleText,
} from "../print/digital-card.ts";
import type { SheetCard, SheetOptions } from "../print/sheet.ts";
import { exportLabelsFor, portraitJpeg } from "./exports.ts";
import { getSelf, readPersonSnapshot } from "./people.ts";
import { readSetting } from "./settings.ts";

export async function scanSheet(ctx: AppContext, query: ScanSheetQuery) {
	const images = await ctx.db
		.selectFrom("card_image")
		.select(["card_id", "side", "cropped_sha", "original_sha"])
		.where("card_id", "in", query.cards)
		.execute();
	const fronts = new Map<string, string>();
	const backs = new Map<string, string>();
	for (const image of images) {
		const sides = image.side === "front" ? fronts : backs;
		sides.set(image.card_id, image.cropped_sha ?? image.original_sha);
	}
	const bytes = new Map<string, Buffer>();
	async function read(sha: string) {
		const existing = bytes.get(sha);
		if (existing) return existing;
		const data = await ctx.blobs.get(sha);
		bytes.set(sha, data);
		return data;
	}
	const cards: SheetCard[] = [];
	for (const id of query.cards) {
		const front = fronts.get(id);
		if (!front) throw notFound("Card", id);
		const back = query.backs === "none" ? undefined : backs.get(id);
		cards.push({
			front: await read(front),
			back: back ? await read(back) : null,
			copies: query.copies,
		});
	}
	const { renderScanSheet } = await import("../print/sheet.ts");
	return renderScanSheet(cards, {
		paper: query.paper,
		card: CARD_SIZES_MM[query.size],
		backs: query.backs,
		cropMarks: query.cropMarks === "1",
		createdAt: ctx.now(),
	});
}

export function digitalCardOf(
	person: PersonDetail,
	identityId: string,
	options: { language: ExportLanguage; portrait?: Buffer },
) {
	return makeCard(person, identityId, { ...exportLabelsFor(options.language), ...options });
}

export async function renderIdentityCard(
	ctx: AppContext,
	id: string,
	identityId: string,
	query: CardSvgQuery,
) {
	const person = await readPersonSnapshot(ctx.db, id);
	roleOf(person, identityId);
	const { language } = await readSetting(ctx.db, "preferences");
	const portrait =
		query.photo === "1" && person.avatarSha ? await portraitJpeg(ctx, person.avatarSha, 256) : null;
	const { svg, overflow, qr, qrMatrix } = renderDigitalCard(person, identityId, {
		...query,
		...exportLabelsFor(language),
		...(portrait ? { portrait } : {}),
	});
	return { svg, overflow, qr, qrMatrix };
}

export async function identityCardSheet(
	ctx: AppContext,
	id: string,
	identityId: string,
	query: CardSheetQuery,
) {
	const { svg, qr } = await renderIdentityCard(ctx, id, identityId, query);
	const { renderScanSheet, sheetCapacity } = await import("../print/sheet.ts");
	const front = await cardSvgToPng(svg, 600);
	const options: SheetOptions = {
		paper: query.paper,
		card: CARD_SIZES_MM[query.size],
		backs: "none",
		cropMarks: query.cropMarks === "1",
		createdAt: ctx.now(),
	};
	// Reuse the same bytes in every slot so the sheet embeds just one image.
	const cards = Array.from({ length: query.count ?? sheetCapacity(options) }, () => ({
		front,
		back: null,
	}));
	const { pdf } = await renderScanSheet(cards, options);
	return { pdf, qr };
}

export async function selfCards(ctx: AppContext): Promise<SelfCards> {
	const person = await getSelf(ctx.db);
	if (!person) return { person: null };
	const roles = person.identities.map((role) => {
		const path = `/api/people/${person.id}/identities/${role.id}`;
		return {
			identityId: role.id,
			...roleText(role),
			isCurrent: role.isCurrent,
			svgUrl: `${path}/card.svg`,
			pngUrl: `${path}/card.png`,
			vCardUrl: `${path}/contact.vcf`,
		};
	});
	return { person: { id: person.id, name: person.name, roles } };
}
