import { z } from "zod";
import { version } from "../../../package.json";
import { toVCards } from "../../../src/server/export/vcard-writer.ts";
import { bilingual, matchKey } from "../../../src/shared/bilingual.ts";
import type { Contact, Identity, PersonDetail } from "../../../src/shared/model.ts";
import { splitExtension } from "../../../src/shared/phone.ts";
import { parseUrl } from "../../../src/shared/url.ts";
import type { UiLanguage } from "../../../src/shared/vocab.ts";

export type Translate = (zh: string, en: string) => string;

export function webLink(value: string) {
	if (!value || (/^[a-z][a-z0-9+.-]*:\/\//i.test(value) && !/^https?:\/\//i.test(value)))
		return null;
	const url = parseUrl(/^https?:\/\//i.test(value) ? value : `https://${value}`);
	return url &&
		/^https?:$/.test(url.protocol) &&
		!url.username &&
		!url.password &&
		!/\s/.test(value)
		? url.href
		: null;
}

const line = z
	.string()
	.trim()
	.max(500)
	.regex(/^[^\r\n\p{Cs}]*$/u);
const address = z.string().trim().max(2000);
export const roleSchema = z.strictObject({
	id: z.uuid(),
	company: line,
	companyLatin: line,
	title: line,
	titleLatin: line,
	mobile: line,
	phone: line,
	email: line,
	website: line.refine((v) => !v || !!webLink(v)),
	address,
	addressLatin: address,
	photo: z.instanceof(Blob).nullable(),
	back: z.instanceof(Blob).nullable().default(null),
});
export const contactSchema = z
	.strictObject({
		id: z.uuid(),
		revision: z.uuid(),
		updated: z.iso.datetime(),
		name: line,
		nameLatin: line,
		note: z.string().trim().max(10000),
		isSelf: z.boolean(),
		roles: z.array(roleSchema).min(1).max(100),
	})
	.refine(
		(p) => (p.name || p.nameLatin) && new Set(p.roles.map((r) => r.id)).size === p.roles.length,
	);

export type LocalContact = z.infer<typeof contactSchema>;
export type LocalRole = z.infer<typeof roleSchema>;

export function blankRole(): LocalRole {
	return {
		id: crypto.randomUUID(),
		company: "",
		companyLatin: "",
		title: "",
		titleLatin: "",
		phone: "",
		mobile: "",
		email: "",
		website: "",
		address: "",
		addressLatin: "",
		photo: null,
		back: null,
	};
}
export function blankContact(isSelf = false): LocalContact {
	return {
		id: crypto.randomUUID(),
		revision: crypto.randomUUID(),
		updated: new Date().toISOString(),
		name: "",
		nameLatin: "",
		note: "",
		isSelf,
		roles: [blankRole()],
	};
}

export function displayName(contact: LocalContact) {
	return [contact.name, contact.nameLatin].filter(Boolean).join(" ");
}
export function roleName(role: LocalRole) {
	return [
		[role.company, role.companyLatin].filter(Boolean).join(" "),
		[role.title, role.titleLatin].filter(Boolean).join(" "),
	]
		.filter(Boolean)
		.join(" · ");
}
export function searchKey(p: LocalContact) {
	return [
		p.name,
		p.nameLatin,
		p.note,
		...p.roles.flatMap(
			({
				company,
				companyLatin,
				title,
				titleLatin,
				phone,
				mobile,
				email,
				website,
				address,
				addressLatin,
			}) => [
				company,
				companyLatin,
				title,
				titleLatin,
				phone,
				mobile,
				email,
				website,
				address,
				addressLatin,
			],
		),
	]
		.map(matchKey)
		.join(" ");
}

export function asPerson(p: LocalContact): PersonDetail {
	function identity(role: LocalRole, index: number): Identity {
		const contacts: Contact[] = [];
		function add(kind: Contact["kind"], value: string, valueLatin = "") {
			if (!value && !valueLatin) return;
			const tel = kind === "phone" || kind === "mobile" ? splitExtension(value) : null;
			contacts.push({
				kind,
				value,
				valueLatin,
				extension: tel?.extension ?? "",
				normalized: tel?.number ?? "",
				id: `${role.id}-${kind}`,
				identityId: role.id,
				label: "",
				isPrimary: true,
				status: "active",
				sourceCardId: null,
			});
		}
		add("mobile", role.mobile);
		add("phone", role.phone);
		add("email", role.email);
		add("website", webLink(role.website) ?? "");
		add("address", role.address, role.addressLatin);
		return {
			id: role.id,
			organization:
				role.company || role.companyLatin
					? { id: role.id, kind: "company", name: bilingual(role.company, role.companyLatin) }
					: null,
			department: bilingual(),
			isPrimary: index === 0,
			isCurrent: true,
			startDate: null,
			endDate: null,
			note: "",
			cardIds: [],
			titles:
				role.title || role.titleLatin
					? [
							{
								id: role.id,
								title: bilingual(role.title, role.titleLatin),
								isCurrent: true,
								sourceCardId: null,
							},
						]
					: [],
			contacts,
		};
	}
	return {
		id: p.id,
		name: bilingual(p.name, p.nameLatin),
		identities: p.roles.map(identity),
		reading: "",
		nickname: "",
		isSelf: p.isSelf,
		status: "active",
		note: p.note,
		lastContactedDate: null,
		nextFollowupDate: null,
		nextFollowupNote: "",
		avatarSha: null,
		avatarFaceId: null,
		contacts: [],
		tags: [],
		cards: [],
		photos: [],
		faces: [],
		createdAt: p.updated,
		updatedAt: p.updated,
	};
}

export const productId = `-//My Network//${version}//EN`;
// A public vCard per role. Scans, IDs, private notes and other roles never go in the QR.
export function vcards(rows: LocalContact[], language: UiLanguage) {
	return toVCards(rows.map(asPerson), {
		productId,
		language,
		prefer: language === "en" ? "latin" : "local",
		layout: "identity",
		version: "3.0",
		audience: "public",
	});
}
export function download(data: Blob, name: string) {
	const link = document.createElement("a");
	link.href = URL.createObjectURL(data);
	link.download = name;
	link.click();
	setTimeout(() => URL.revokeObjectURL(link.href), 30000);
}
export function downloadContacts(rows: LocalContact[], language: UiLanguage) {
	download(
		new Blob([vcards(rows, language)], { type: "text/vcard;charset=utf-8" }),
		"contacts.vcf",
	);
}

// Keep this separate from sharing. The owner transfer includes private notes,
// stable contact IDs and the role metadata understood by My Network's importer.
export function privateTransfer(rows: LocalContact[], language: UiLanguage) {
	return toVCards(rows.map(asPerson), {
		productId,
		language,
		prefer: language === "en" ? "latin" : "local",
		layout: "person",
		version: "4.0",
		includeMetadata: true,
		extension: "pause",
	});
}
