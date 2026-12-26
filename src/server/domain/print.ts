import type { CardSheetQuery, CardSvgQuery, ScanSheetQuery, SelfCards } from "../../shared/api.ts";
import { type Bilingual, EMPTY_BILINGUAL, isEmptyBilingual } from "../../shared/bilingual.ts";
import { type DigitalCard, renderCardSvg } from "../../shared/cardsvg.ts";
import { AppError, notFound } from "../../shared/errors.ts";
import type { Identity, PersonDetail } from "../../shared/model.ts";
import { splitExtension } from "../../shared/phone.ts";
import { type ContactKind, PHONE_KINDS } from "../../shared/vocab.ts";
import type { AppContext } from "../context.ts";
import type { ExportLanguage } from "../export/labels.ts";
import { identityVCard, isActiveContact } from "../export/vcard.ts";
import { cardSvgToPng } from "../print/card-png.ts";
import {
	CARD_SIZES_MM,
	renderScanSheet,
	type SheetCard,
	type SheetOptions,
	sheetCapacity,
} from "../print/sheet.ts";
import { exportLabelsFor, portraitJpeg } from "./exports.ts";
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

function publicVCard(person: PersonDetail, identityId: string, language: ExportLanguage) {
	return identityVCard(person, identityId, {
		...exportLabelsFor(language),
		version: "3.0",
		audience: "public",
	});
}

function digitalCardForRole(
	person: PersonDetail,
	role: Identity,
	options: { language: ExportLanguage; portrait?: Buffer },
): DigitalCard {
	return {
		name: person.name,
		reading: person.reading,
		...roleText(role),
		contacts: role.contacts
			.filter(isActiveContact)
			.map(({ kind, label, value, normalized, valueLatin, extension }) => {
				// A stored phone may already include the extension that the renderer appends.
				const raw = kind === "address" ? value : value || normalized;
				const printed = PHONE_KINDS.includes(kind) && extension ? splitExtension(raw).number : raw;
				return { kind, label, value: printed, valueLatin, extension };
			}),
		qrText: publicVCard(person, role.id, options.language),
		photoDataUrl: options.portrait
			? `data:image/jpeg;base64,${options.portrait.toString("base64")}`
			: null,
	};
}

function roleOf(person: PersonDetail, identityId: string) {
	const role = person.identities.find((role) => role.id === identityId);
	if (!role) throw notFound("Identity", identityId);
	return role;
}

export function digitalCardOf(
	person: PersonDetail,
	identityId: string,
	options: { language: ExportLanguage; portrait?: Buffer },
): DigitalCard {
	return digitalCardForRole(person, roleOf(person, identityId), options);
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

// Each step edits a private copy of the QR fields. The printed lines always use the full card.
function* qrVersions(
	person: PersonDetail,
	source: Identity,
	full: string,
	language: ExportLanguage,
	script: CardSvgQuery["script"],
) {
	yield { qrText: full, qr: "full" };
	const omitted = new Set<string>();
	const role = { ...source, contacts: source.contacts.filter(isActiveContact) };
	const record = { ...person, identities: [role] };
	const reduced = () => ({
		qrText: publicVCard(record, role.id, language),
		qr: `reduced:${[...omitted].join(",")}`,
	});
	function omit(group: string, matches: (kind: ContactKind) => boolean) {
		const kept = role.contacts.filter((c) => !matches(c.kind));
		if (kept.length !== role.contacts.length) omitted.add(group);
		role.contacts = kept;
	}
	omit(
		"social",
		(kind) => !["phone", "mobile", "fax", "email", "website", "address"].includes(kind),
	);
	omit("fax", (kind) => kind === "fax");
	if (omitted.size) yield reduced();

	const before = omitted.size;
	omit("website", (kind) => kind === "website");
	omit("address", (kind) => kind === "address");
	if (omitted.size > before) yield reduced();

	if (!isEmptyBilingual(role.department)) omitted.add("department");
	role.department = EMPTY_BILINGUAL;
	function firstScript(text: Bilingual) {
		if (!text.local || !text.latin) return text;
		omitted.add("second-script");
		return script === "latin" ? { local: "", latin: text.latin } : { local: text.local, latin: "" };
	}
	record.name = firstScript(record.name);
	if (role.organization)
		role.organization = { ...role.organization, name: firstScript(role.organization.name) };
	role.titles = role.titles.map((t) => ({ ...t, title: firstScript(t.title) }));
	if (omitted.has("department") || omitted.has("second-script")) yield reduced();

	const phone = role.contacts.find((c) => c.kind === "phone" || c.kind === "mobile");
	const email = role.contacts.find((c) => c.kind === "email");
	role.contacts = role.contacts
		.filter((c) => c === phone || c === email)
		.map((c) => ({ ...c, label: "" }));
	role.titles = role.titles.filter((t) => t.isCurrent);
	record.reading = "";
	omitted.add("other-contacts");
	yield reduced();
}

export async function renderIdentityCard(
	ctx: AppContext,
	id: string,
	identityId: string,
	query: CardSvgQuery,
) {
	const person = await getPerson(ctx.db, id);
	const role = roleOf(person, identityId);
	const { language } = await readSetting(ctx.db, "preferences");
	const portrait =
		query.photo === "1" && person.avatarSha ? await portraitJpeg(ctx, person.avatarSha, 256) : null;
	const card = digitalCardForRole(person, role, portrait ? { language, portrait } : { language });
	const { width, height } = CARD_SIZES_MM[query.size];
	const options = {
		template: query.template,
		script: query.script,
		accent: query.accent,
		widthMm: width,
		heightMm: height,
		kindLabels: kindLabels(language),
	};
	const render = (qrText: string) => renderCardSvg({ ...card, qrText }, options);
	for (const { qrText, qr } of qrVersions(person, role, card.qrText, language, query.script)) {
		try {
			return { ...render(qrText), qr };
		} catch (error) {
			if (!(error instanceof AppError) || error.details?.reason !== "qr_too_long") throw error;
		}
	}
	return { ...render(""), qr: "none" };
}

export async function identityCardSheet(
	ctx: AppContext,
	id: string,
	identityId: string,
	query: CardSheetQuery,
) {
	const { svg, qr } = await renderIdentityCard(ctx, id, identityId, query);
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
