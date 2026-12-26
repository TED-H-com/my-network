import type { CardSvgQuery, ScanSheetQuery, SelfCards } from "../../shared/api.ts";
import { EMPTY_BILINGUAL } from "../../shared/bilingual.ts";
import { type DigitalCard, renderCardSvg } from "../../shared/cardsvg.ts";
import { notFound } from "../../shared/errors.ts";
import type { Identity, PersonDetail } from "../../shared/model.ts";
import { splitExtension } from "../../shared/phone.ts";
import { type ContactKind, PHONE_KINDS } from "../../shared/vocab.ts";
import type { AppContext } from "../context.ts";
import type { ExportLanguage } from "../export/labels.ts";
import { identityVCard } from "../export/vcard.ts";
import { CARD_SIZES_MM, renderScanSheet, type SheetCard } from "../print/sheet.ts";
import { exportLabelsFor, portraitJpeg, publicRole } from "./exports.ts";
import { getPerson, getSelf } from "./people.ts";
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
	return renderScanSheet(cards, {
		paper: query.paper,
		card: CARD_SIZES_MM[query.size],
		backs: query.backs,
		cropMarks: query.cropMarks === "1",
		createdAt: ctx.now(),
	});
}

function roleText(role: Identity) {
	return {
		organization: role.organization?.name ?? EMPTY_BILINGUAL,
		department: role.department,
		titles: role.titles.filter((title) => title.isCurrent).map((title) => title.title),
	};
}

export function digitalCardOf(
	person: PersonDetail,
	identityId: string,
	options: { language: ExportLanguage; portrait?: Buffer },
): DigitalCard {
	const role = person.identities.find((role) => role.id === identityId);
	if (!role) throw notFound("Identity", identityId);
	return {
		name: person.name,
		reading: person.reading,
		...roleText(role),
		contacts: publicRole(role).contacts.map(
			({ kind, label, value, normalized, valueLatin, extension }) => {
				// A stored phone may already include the extension that the renderer appends.
				const raw = kind === "address" ? value : value || normalized;
				const printed = PHONE_KINDS.includes(kind) && extension ? splitExtension(raw).number : raw;
				return { kind, label, value: printed, valueLatin, extension };
			},
		),
		qrText: identityVCard(person, identityId, {
			...exportLabelsFor(options.language),
			version: "3.0",
			audience: "public",
		}),
		photoDataUrl: options.portrait
			? `data:image/jpeg;base64,${options.portrait.toString("base64")}`
			: null,
	};
}

function kindLabels(language: ExportLanguage): Record<ContactKind, string> {
	const english = language === "en";
	return {
		mobile: english ? "Mobile" : "手機",
		phone: english ? "Phone" : "電話",
		fax: english ? "Fax" : "傳真",
		email: english ? "Email" : "電子郵件",
		address: english ? "Address" : "地址",
		website: english ? "Web" : "網站",
		line: "LINE",
		wechat: english ? "WeChat" : "微信",
		whatsapp: "WhatsApp",
		telegram: "Telegram",
		facebook: "Facebook",
		instagram: "Instagram",
		linkedin: "LinkedIn",
		x: "X",
		other: english ? "Other" : "其他",
	};
}

export async function renderIdentityCard(
	ctx: AppContext,
	id: string,
	identityId: string,
	query: CardSvgQuery,
) {
	const person = await getPerson(ctx.db, id);
	const { language } = await readSetting(ctx.db, "preferences");
	const portrait =
		query.photo === "1" && person.avatarSha ? await portraitJpeg(ctx, person.avatarSha, 256) : null;
	const card = digitalCardOf(person, identityId, portrait ? { language, portrait } : { language });
	const { width, height } = CARD_SIZES_MM[query.size];
	return renderCardSvg(card, {
		template: query.template,
		script: query.script,
		accent: query.accent,
		widthMm: width,
		heightMm: height,
		kindLabels: kindLabels(language),
	});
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
