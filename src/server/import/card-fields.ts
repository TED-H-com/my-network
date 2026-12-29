import { type ParsedVCardText, parseVCards } from "../export/parse-vcard.ts";
import { vCardMetadata } from "../export/transfer.ts";
import { readJson } from "./transfer.ts";

// These are format, provenance or device metadata with no facts about the person. A trailing dash denotes a prefix.
export const IGNORED_VCARD_PROPERTIES = [
	"VERSION",
	"PRODID",
	"UID",
	"REV",
	"KIND",
	"CLASS",
	"MAILER",
	"PROFILE",
	"SOURCE",
	"NAME",
	"CLIENTPIDMAP",
	"XML",
	"X-ABADR",
	"X-ABSHOWAS",
	"X-ABUID",
	"X-ABCROP-RECTANGLE",
	"X-IMAGETYPE",
	"X-IMAGEHASH",
	"X-SHARED-PHOTO-DISPLAY-PREF",
	"X-ADDRESSING-GRAMMAR",
	"X-MS-CARDPICTURE",
	"X-APPLE-",
	"X-MS-OL-",
	"X-EVOLUTION-",
	"X-MOZILLA-",
	"X-WAB-",
] as const;

const ignoredPrefixes = IGNORED_VCARD_PROPERTIES.filter((key) => key.endsWith("-"));
const known = new Set<string>([
	...IGNORED_VCARD_PROPERTIES,
	"FN",
	"N",
	"X-NAME-LOCAL",
	"X-NAME-LATIN",
	"X-PHONETIC-LAST-NAME",
	"X-PHONETIC-FIRST-NAME",
	"SOUND",
	"SORT-STRING",
	"NOTE",
	"NICKNAME",
	"ORG",
	"TITLE",
	"TEL",
	"EMAIL",
	"URL",
	"ADR",
	"IMPP",
	"X-SOCIALPROFILE",
	"X-OTHER-CONTACT",
	"X-TAX-ID",
	"X-ABLABEL",
	"CATEGORIES",
	"PHOTO",
]);

const descriptions = new Map([
	["BDAY", "Birthday"],
	["ANNIVERSARY", "Anniversary"],
	["X-ANNIVERSARY", "Anniversary"],
	["GEO", "Location"],
	["TZ", "Time zone"],
	["LANG", "Language"],
	["ROLE", "Role"],
	["GENDER", "Gender"],
	["X-GENDER", "Gender"],
	["X-MAIDENNAME", "Maiden name"],
	["RELATED", "Related person"],
	["X-ABRELATEDNAMES", "Related person"],
	["X-ABDATE", "Date"],
	["KEY", "Public key"],
	["LOGO", "Logo"],
	["SOUND", "Sound"],
]);

export function* blocks(text: string) {
	let lines: string[] | undefined;
	for (const match of text.matchAll(/[^\r\n]+/g)) {
		const line = match[0];
		if (/^BEGIN:VCARD\s*$/i.test(line)) lines = [];
		else if (lines && /^END:VCARD\s*$/i.test(line)) {
			yield lines;
			lines = undefined;
		} else if (lines) lines.push(line);
	}
}

function extraLabel(key: string) {
	const label = key.replace(/^X-/, "").replaceAll("-", " ").toLowerCase();
	return descriptions.get(key) ?? label.charAt(0).toUpperCase() + label.slice(1);
}

// Avoid interpreting an existing NOTE parameter as one we inserted, even in a folded header.
function privateParameter(lines: string[]) {
	const used = new Set<string>();
	let previous = "";
	for (const line of lines) {
		const folded = /^[ \t]/.test(line);
		const text = folded ? previous + line.slice(1) : line;
		for (const [name] of text.matchAll(/X-MN-PROPERTY[0-9]*/gi)) used.add(name.toUpperCase());
		previous = text.slice(-32);
	}
	let name = "X-MN-PROPERTY";
	for (let i = 1; used.has(name); i++) name = `X-MN-PROPERTY${i}`;
	return name;
}

export function cardFields(lines: string[]) {
	const parameter = privateParameter(lines);
	const skipped: string[] = [];
	const names: ("local" | "latin")[] = [];
	const detailOrder: string[] = [];
	const labelCopies: string[] = [];
	// Keep the original key on the decoded entry. A malformed line may yield no entry.
	let soft = false;
	let copyingLabel = false;
	for (const [i, line] of lines.entries()) {
		if (soft || /^[ \t]/.test(line)) {
			if (copyingLabel) labelCopies.push(line);
			soft = soft && line.endsWith("=");
			continue;
		}
		copyingLabel = false;
		const match = /^((?:[\w-]+\.)?)([\w-]+)(?=\s*[:;])/.exec(line);
		const key = match?.[2]?.toUpperCase();
		if (!key || !match || key === "PHOTO") continue;
		const colon = line.indexOf(":");
		const header = colon < 0 ? line : line.slice(0, colon);
		soft = /QUOTED-PRINTABLE/i.test(header) && line.endsWith("=");
		if (
			key === "LOGO" ||
			key === "KEY" ||
			(key === "SOUND" &&
				(/[;=]\s*"?(?:B|BASE64|BINARY)"?\s*(?:;|$)/i.test(header) ||
					/^data:audio\//i.test(line.slice(colon + 1))))
		) {
			skipped.push(`${descriptions.get(key) ?? key} attachment`);
			lines[i] = `LOGO${line.slice(match[0].length)}`;
			continue;
		}
		if (key === "X-NAME-LOCAL" || key === "X-NAME-LATIN")
			names.push(key === "X-NAME-LOCAL" ? "local" : "latin");
		if (
			[
				"TEL",
				"EMAIL",
				"URL",
				"ADR",
				"IMPP",
				"X-SOCIALPROFILE",
				"X-OTHER-CONTACT",
				"X-TAX-ID",
			].includes(key)
		)
			detailOrder.push(key);
		if (
			key !== "PRODID" &&
			key !== "X-ABLABEL" &&
			(known.has(key) || ignoredPrefixes.some((prefix) => key.startsWith(prefix)))
		)
			continue;
		const rewritten = `${match[1]}NOTE;${parameter}=${key}${line.slice(match[0].length)}`;
		if (key === "X-ABLABEL") {
			// Leave the original for the parser's phone/URL labels, including extension handling.
			copyingLabel = true;
			labelCopies.push(rewritten);
		} else lines[i] = rewritten;
	}
	const [card] = parseVCards(["BEGIN:VCARD", ...lines, ...labelCopies, "END:VCARD"].join("\n"));
	if (!card) return null;
	const identities: ParsedVCardText[] = [];
	const labels: ParsedVCardText[] = [];
	const notes: string[] = [];
	const extras: { key: string; label: string; value: string }[] = [];
	const groupLabels = new Map<string, string>();
	const products = card.noteEntries.filter((entry) => entry.params[parameter] === "PRODID");
	const own =
		products.length === 1 &&
		/^-\/\/My Network\/\/(?:[\w.+-]+\/\/)?EN$/i.test(products[0]?.value ?? "");
	const metadata =
		own && card.version === "4.0"
			? readJson(
					card.noteEntries.find((entry) => entry.params[parameter] === "X-MYNETWORK-METADATA")
						?.value ?? "",
					vCardMetadata,
				)
			: undefined;
	for (const entry of card.noteEntries) {
		const key = entry.params[parameter];
		if (key === "X-ABLABEL" && entry.group)
			groupLabels.set(entry.group.toLowerCase(), entry.value.replace(/^_\$!<(.+)>!\$_$/, "$1"));
	}
	for (const entry of card.noteEntries) {
		const key = entry.params[parameter] ?? "NOTE";
		if (key === "PRODID" || key === "X-ABLABEL" || key === "X-MYNETWORK-METADATA") continue;
		if (metadata && key === "NOTE" && entry.group === "summary") continue;
		if (key === "X-IDENTITY" && own && card.version === "4.0") {
			identities.push(entry);
			continue;
		}
		if (key === "LABEL") {
			labels.push(entry);
			continue;
		}
		if (key === "NOTE") {
			notes.push(entry.value);
			continue;
		}
		let value = entry.value;
		let label = extraLabel(key);
		if (key === "X-ANDROID-CUSTOM") {
			const [path = "", data = ""] = value.split(";");
			const field = path.split("/").at(-1) ?? "";
			if (field === "nickname" && !card.nickname) {
				card.nickname = data;
				continue;
			}
			label =
				field === "relation"
					? "Related person"
					: field === "contact_event"
						? "Date"
						: field || label;
			value = data;
		}
		if (value)
			extras.push({ key, label: groupLabels.get(entry.group.toLowerCase()) || label, value });
	}
	return { card, skipped, extras, names, identities, labels, notes, own, metadata, detailOrder };
}

export type CardFields = NonNullable<ReturnType<typeof cardFields>>;
