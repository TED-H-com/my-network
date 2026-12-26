import type { CardSvgQuery } from "../../shared/api.ts";
import { type Bilingual, EMPTY_BILINGUAL, isEmptyBilingual } from "../../shared/bilingual.ts";
import { CARD_SIZES_MM } from "../../shared/card-sizes.ts";
import { type DigitalCard, renderCardSvg } from "../../shared/cardsvg.ts";
import { bytesToBase64 } from "../../shared/encoding.ts";
import { AppError, notFound } from "../../shared/errors.ts";
import type { Identity, PersonDetail } from "../../shared/model.ts";
import { splitExtension } from "../../shared/phone.ts";
import { type ContactKind, PHONE_KINDS } from "../../shared/vocab.ts";
import type { ExportLanguage } from "../export/labels.ts";
import { identityVCard, isActiveContact } from "../export/vcard-writer.ts";

interface CardDataOptions {
	language: ExportLanguage;
	productId: string;
	portrait?: Uint8Array;
}

export function roleText(role: Identity) {
	return {
		organization: role.organization?.name ?? EMPTY_BILINGUAL,
		department: role.department,
		titles: role.titles.filter((title) => title.isCurrent).map((title) => title.title),
	};
}

function publicVCard(
	person: PersonDetail,
	identityId: string,
	{ language, productId }: CardDataOptions,
) {
	return identityVCard(person, identityId, {
		language,
		productId,
		prefer: language === "en" ? "latin" : "local",
		version: "3.0",
		audience: "public",
	});
}

function digitalCardForRole(
	person: PersonDetail,
	role: Identity,
	options: CardDataOptions,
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
		qrText: publicVCard(person, role.id, options),
		photoDataUrl: options.portrait
			? `data:image/jpeg;base64,${bytesToBase64(options.portrait)}`
			: null,
	};
}

export function roleOf(person: PersonDetail, identityId: string) {
	const role = person.identities.find((role) => role.id === identityId);
	if (!role) throw notFound("Identity", identityId);
	return role;
}

export function digitalCardOf(
	person: PersonDetail,
	identityId: string,
	options: CardDataOptions,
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
	options: CardDataOptions,
	script: CardSvgQuery["script"],
) {
	yield { qrText: full, qr: "full" };
	const omitted = new Set<string>();
	const role = { ...source, contacts: source.contacts.filter(isActiveContact) };
	const record = { ...person, identities: [role] };
	const reduced = () => ({
		qrText: publicVCard(record, role.id, options),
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

export function renderDigitalCard(
	person: PersonDetail,
	identityId: string,
	query: Omit<CardSvgQuery, "photo"> & CardDataOptions,
) {
	const role = roleOf(person, identityId);
	const card = digitalCardForRole(person, role, query);
	const { width, height } = CARD_SIZES_MM[query.size];
	const options = {
		template: query.template,
		script: query.script,
		accent: query.accent,
		widthMm: width,
		heightMm: height,
		kindLabels: kindLabels(query.language),
	};
	const render = (qrText: string) => renderCardSvg({ ...card, qrText }, options);
	for (const { qrText, qr } of qrVersions(person, role, card.qrText, query, query.script)) {
		try {
			return { ...render(qrText), qr, qrText };
		} catch (error) {
			if (!(error instanceof AppError) || error.details?.reason !== "qr_too_long") throw error;
		}
	}
	return { ...render(""), qr: "none", qrText: "" };
}
