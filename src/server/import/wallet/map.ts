import { createHash } from "node:crypto";
import {
	type Bilingual,
	bilingual,
	hasLatinLetters,
	hasMatchableText,
} from "../../../shared/bilingual.ts";
import { relationshipSchema } from "../../../shared/confirm.ts";
import {
	contactEditSchema,
	PERSON_LIMITS,
	personEditSchema,
	ROLE_LIMITS,
	tagEditSchema,
} from "../../../shared/edit.ts";
import {
	type CardDraft,
	CHECK_REASONS,
	type ExtractedContact,
	emptyDraft,
} from "../../../shared/extraction.ts";
import { fullFrameQuad, isConvexQuad, quadSignedArea } from "../../../shared/geometry.ts";
import { localDate } from "../../../shared/ids.ts";
import { TAX_ID_LABEL } from "../../../shared/tax-id.ts";
import type { WalletRow } from "../../../shared/wallet.ts";
import { sha256Hex } from "../../blobs/store.ts";
import { fullName, hasLocalScript, newRole, structuredName } from "../draft.ts";
import type { Fields, SourceEntry } from "./parse.ts";

export interface Choices {
	useCreationDate?: boolean;
	categories?: "all" | ReadonlySet<string>;
	longNotes?: "omitBackground" | "skip" | undefined;
}

export interface Picture {
	sha256: string;
	orientation: number;
	read(signal?: AbortSignal): Promise<Buffer>;
}

function nameOf(
	f: Fields,
	draft: CardDraft,
	parts: { familyName: Bilingual; givenName: Bilingual },
) {
	// Each explicit pair owns its side. A lone legacy pair can also
	// contain a Latin name, as in vCard. Never let it replace the English pair.
	const english = !!(f.surnameEn?.trim() || f.givenNameEn?.trim());
	const family = english ? bilingual(f.lastName, f.surnameEn) : fullName(f.lastName ?? "");
	const given = english ? bilingual(f.firstName, f.givenNameEn) : fullName(f.firstName ?? "");
	const pair = structuredName(null, family, given);
	function placed(value = "") {
		const local = hasLocalScript(value);
		if (local === hasLatinLetters(value)) return "";
		const side = local ? "local" : "latin";
		return pair[side] ? value : "";
	}
	const prefix = placed(f.prefix);
	const suffix = placed(f.suffix);
	// An unplaced affix cannot be safely attributed to either pair.
	const ambiguous = (f.prefix?.trim() && !prefix) || (f.suffix?.trim() && !suffix);
	const name = structuredName(
		ambiguous ? null : parts,
		family,
		given,
		placed(f.middleName),
		prefix,
		suffix,
	);
	if (f.fn?.trim() && f.nameEn?.trim()) return bilingual(f.fn, f.nameEn);
	if (f.fn?.trim() || f.nameEn?.trim()) return fullName(f.fn?.trim() ? f.fn : (f.nameEn ?? ""));
	for (const side of ["local", "latin"] as const) {
		if (name[side])
			draft.uncertain.push({
				path: `person.name.${side}`,
				reason: CHECK_REASONS.walletNameOrder,
			});
	}
	return name;
}

function address(f: Fields) {
	const {
		postalCode = "",
		region = "",
		locality = "",
		streetAddress = "",
		extendedAddress = "",
		poBox = "",
		country = "",
	} = f;
	const local = [postalCode, region, locality, streetAddress, extendedAddress, poBox, country].some(
		hasLocalScript,
	);
	const nation = /^(台灣|臺灣|Taiwan|TW|ROC)$/i.test(country.trim()) ? "" : country;
	if (local) {
		const building = extendedAddress ? `（${extendedAddress}）` : "";
		return [postalCode, region + locality + streetAddress + building + poBox + nation]
			.filter(Boolean)
			.join(" ");
	}
	return [
		streetAddress,
		extendedAddress && `(${extendedAddress})`,
		poBox,
		locality,
		[region, postalCode].filter(Boolean).join(" "),
		nation,
	]
		.filter(Boolean)
		.join(", ");
}

function details(f: Fields, draft: CardDraft) {
	const role = newRole(true);
	role.organization = bilingual(f.orgName, f.companyEn);
	role.department = bilingual(f.orgUnit, f.departmentEn);
	if (f.title || f.titleEn) role.titles.push(bilingual(f.title, f.titleEn));
	if (f.orgName || f.companyEn || f.orgUnit || f.departmentEn || role.titles.length || f.taxId)
		draft.identities.push(role);
	const work = draft.identities[0]?.contacts ?? draft.sharedContacts;
	function add(kind: ExtractedContact["kind"], value: string, type = "", extension = "") {
		const home = type === "home" && kind !== "website";
		const label = home
			? "住家"
			: type === "service" && kind === "phone"
				? "客服專線"
				: type === "work"
					? ""
					: type;
		const latin = kind === "address" && !hasLocalScript(value);
		(home ? draft.sharedContacts : work).push({
			kind,
			value: latin ? "" : value,
			valueLatin: latin ? value : "",
			extension,
			label,
		});
	}
	for (const { type, value, ext } of f.phones ?? []) {
		if (type === "cell") add("mobile", value, "", ext);
		else add("phone", value, type, ext);
	}
	for (const { type, value, ext } of f.faxes ?? []) add("fax", value, type, ext);
	for (const { type, value } of f.emails ?? []) add("email", value, type);
	for (const { type, value } of f.urls ?? []) add("website", value, type);
	if (f.taxId) add("other", f.taxId, TAX_ID_LABEL);
	const joined = address(f);
	if (joined) add("address", joined);
}

function notes(f: Fields, { local, latin }: CardDraft["person"]["name"], pictured: boolean) {
	const names: string[] = [];
	function add(label: string, value: string | undefined, always = false) {
		if (value && (always || (!local.includes(value) && !latin.includes(value))))
			names.push(`${label}：${value}`);
	}
	// A card draft has only the display name. Keep the source boundaries even before confirmation.
	add("姓氏", f.lastName, pictured);
	add("名字", f.firstName, pictured);
	add("英文姓氏", f.surnameEn, pictured);
	add("英文名字", f.givenNameEn, pictured);
	add("中間名", f.middleName);
	add("前綴", f.prefix);
	add("後綴", f.suffix);
	const background = [];
	if (f.background) background.push(f.background);
	if (f.companySummary) background.push("公司摘要", f.companySummary);
	if (f.personalSummary) background.push("個人摘要", f.personalSummary);
	for (const { title, url } of f.backgroundSources ?? []) {
		if (title || url) background.push([title, url].filter(Boolean).join(" — "));
	}
	if (background.length) background.unshift("背景資料（由名片快手的研究功能撰寫，未經查證）");
	function build(lines: string[]) {
		if (!lines.length) return f.note ?? "";
		return [f.note, "— 名片快手 —", ...lines].filter(Boolean).join("\n");
	}
	return { full: build([...names, ...background]), withoutBackground: build(names) };
}

function problemsOf(
	draft: CardDraft,
	note: string,
	noteLimit: number | null,
	parts: { familyName: Bilingual; givenName: Bilingual },
) {
	const problems: WalletRow["problems"] = [];
	function check(field: string, actual: number, limit: number | null) {
		if (limit !== null && actual > limit)
			problems.push({ reason: "wallet_field_limit", field, actual, limit });
	}
	const pairLimit = personEditSchema.shape.name.shape.local.maxLength;
	function pair(path: string, value: CardDraft["person"]["name"]) {
		check(`${path}.local`, value.local.length, pairLimit);
		check(`${path}.latin`, value.latin.length, pairLimit);
	}
	function contacts(path: string, values: ExtractedContact[], limit: number) {
		check(path, values.length, limit);
		for (const [i, c] of values.entries()) {
			for (const key of ["value", "valueLatin", "extension", "label"] as const)
				check(`${path}[${i}].${key}`, c[key].length, contactEditSchema.shape[key].maxLength);
		}
	}
	pair("person.name", draft.person.name);
	pair("person.familyName", parts.familyName);
	pair("person.givenName", parts.givenName);
	contacts("sharedContacts", draft.sharedContacts, PERSON_LIMITS.contacts);
	const role = draft.identities[0];
	if (role) {
		pair("identities[0].organization", role.organization);
		pair("identities[0].department", role.department);
		if (role.titles[0]) pair("identities[0].titles[0]", role.titles[0]);
		contacts("identities[0].contacts", role.contacts, ROLE_LIMITS.contacts);
	}
	check("tags", draft.tags.length, PERSON_LIMITS.tags);
	for (const [i, tag] of draft.tags.entries()) {
		const field = `tags[${i}].name`;
		check(field, tag.name.length, tagEditSchema.shape.name.maxLength);
		if (!hasMatchableText(tag.name))
			problems.push({ reason: "wallet_tag_name", field, name: tag.name });
	}
	check("note", note.length, noteLimit);
	return problems;
}

function picturePlan(f: Fields, original: Picture | null, display: Picture | null) {
	const orientationIgnored = original !== null && original.orientation !== 1;
	const useOriginal = f.displayIsOriginal || orientationIgnored;
	const suppliedCrop = original && !useOriginal ? display : null;
	const corners = original && !useOriginal ? f.cropQuad : null;
	const invalid =
		corners &&
		(!isConvexQuad(corners) ||
			quadSignedArea(corners) <= 0 ||
			corners.some(({ x, y }) => x < 0 || x > 1 || y < 0 || y > 1));
	return {
		front: original ?? display,
		corners: corners ?? (suppliedCrop || (!original && !display) ? null : fullFrameQuad(1, 1)),
		suppliedCrop,
		croppedOnly: !original && !!display,
		orientationIgnored,
		invalidCorners: !!invalid,
	};
}

export function mapWallet(
	entry: SourceEntry,
	original: Picture | null,
	display: Picture | null,
	timeZone: string,
	choices: Choices = {},
) {
	const { fields: f, notImported } = entry;
	const draft = emptyDraft();
	const parts = { familyName: bilingual(), givenName: bilingual() };
	draft.person.name = nameOf(f, draft, parts);
	details(f, draft);
	const names = new Set<string>();
	for (const [name] of (f.categories ?? "").matchAll(/[^、]+/gu)) {
		if (name.trim()) names.add(name.trim());
	}
	const tagNames = [...names];
	for (const name of tagNames)
		if (choices.categories === "all" || choices.categories?.has(name))
			draft.tags.push({ name, category: "custom" });
	const pictured = !!(original || display);
	const { full, withoutBackground } = notes(f, draft.person.name, pictured);
	const noteSchema = pictured ? relationshipSchema.shape.note : personEditSchema.shape.note;
	const longNote = !noteSchema.safeParse(full).success;
	const note = longNote && choices.longNotes === "omitBackground" ? withoutBackground : full;
	const pictures = picturePlan(f, original, display);
	const problems = problemsOf(draft, note, noteSchema.maxLength, parts);
	const reason = pictures.invalidCorners ? "wallet_corners" : (problems[0]?.reason ?? null);
	// Only the source contributes to these digests. File names, owner's choices,
	// foreign mail drafts, thumbnails and unused timestamps are not source content.
	const {
		originalImageFile,
		displayImageFile,
		thumbnailImageFile,
		photoEnhanced,
		emailSubject,
		emailBody,
		updatedAt,
		timestamp,
		createdAt: sourceTime,
		...preserved
	} = f;
	const createdAt =
		sourceTime ?? (timestamp === undefined ? null : new Date(timestamp).toISOString());
	const date = relationshipSchema.shape.receivedDate.safeParse(
		createdAt ? localDate(timeZone, new Date(createdAt)) : null,
	);
	const creationDate = date.data ?? null;
	const warnings: { reason: string; actual?: number; limit?: number | null }[] = [];
	if (!date.success) warnings.push({ reason: "wallet_date" });
	if (pictures.orientationIgnored) warnings.push({ reason: "wallet_orientation" });
	if (pictures.croppedOnly) warnings.push({ reason: "wallet_cropped_only" });
	if (longNote)
		warnings.push({
			reason: "wallet_long_note",
			actual: full.length,
			limit: noteSchema.maxLength,
		});
	// The parser emits each object (including nested arrays of contacts) in
	// schema order. Normalize legacy timestamps to the same field position.
	const canonical = JSON.stringify({ ...preserved, createdAt });
	// Plain digests travel with a backup, so an installation restored under another
	// master key still recognizes what it imported or permanently deleted. Computing
	// either value takes the source record itself. Changing this scheme orphans stored keys.
	const digest = (kind: "identity" | "content", text: string) =>
		createHash("sha256").update(`mynetwork/wallet/v1\0${kind}\0`).update(text).digest("base64url");
	const identity = digest(
		"identity",
		JSON.stringify([
			createdAt,
			createdAt && pictures.front ? pictures.front.sha256 : sha256Hex(Buffer.from(canonical)),
		]),
	);
	const content = digest("content", JSON.stringify([canonical, original?.sha256, display?.sha256]));
	return {
		draft,
		note,
		...parts,
		tagNames,
		pictures,
		identity,
		content,
		createdAt,
		creationDate,
		receivedDate: choices.useCreationDate ? creationDate : null,
		warnings,
		reason,
		problems,
		uncertain: draft.uncertain,
		notImported,
		hasEmailDraft: !!(emailSubject || emailBody),
		enhanced: !!photoEnhanced,
		longNote,
		skip: longNote && choices.longNotes === "skip",
		canImport: !reason,
	};
}
