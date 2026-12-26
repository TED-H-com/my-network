import { hasNonLatinScript } from "../../shared/bilingual.ts";
import { decodeUriPart, parseTelUri, splitEscaped } from "../export/content-line.ts";
import { type ParsedVCard, parseVCards } from "../export/vcard.ts";

export type QrUrlService =
	"line" | "wechat" | "linkedin" | "facebook" | "instagram" | "whatsapp" | "telegram" | "x" | "web";

export type QrPayload =
	| { kind: "vcard"; cards: ParsedVCard[] }
	| {
			kind: "mecard";
			name: string;
			reading: string;
			phones: string[];
			emails: string[];
			urls: string[];
			address: string;
			org: string;
			note: string;
	  }
	| {
			kind: "url";
			url: string;
			service: QrUrlService;
			handle: string;
	  }
	| { kind: "email"; address: string }
	| { kind: "phone"; number: string }
	| { kind: "text"; text: string };

function* docomoFields(text: string) {
	for (const field of splitEscaped(text, ";")) {
		// Keys are plain ASCII. Everything after the first colon belongs to the value.
		const colon = field.indexOf(":");
		if (colon <= 0) continue;
		const key = field.slice(0, colon).trim().toUpperCase();
		const raw = field.slice(colon + 1);
		const value = unescapeDocomo(raw);
		if (value.trim()) yield { key, raw, value };
	}
}

function unescapeDocomo(raw: string): string {
	return raw.replace(/\\([\\;:,])/g, "$1");
}

function formatDocomoCompoundName(raw: string): string {
	const parts = splitEscaped(raw, ",")
		.map((p) => unescapeDocomo(p).trim())
		.filter((p) => p !== "");
	if (parts.length === 0) return "";
	if (parts.length === 1) return parts[0] ?? "";

	const hasNonLatin = parts.some((p) => hasNonLatinScript(p));
	if (hasNonLatin) {
		// East Asian order: Family followed immediately by Given (`山田,太郎` -> `山田太郎`).
		return parts.join("");
	}
	// Western order in MECARD `N:Family,Given`: reorder to `Given ... Family`.
	const family = parts[0] ?? "";
	const rest = parts.slice(1);
	return [...rest, family].join(" ");
}

function parseMecard(trimmed: string, original: string): QrPayload {
	const card: Extract<QrPayload, { kind: "mecard" }> = {
		kind: "mecard",
		name: "",
		reading: "",
		phones: [],
		emails: [],
		urls: [],
		address: "",
		org: "",
		note: "",
	};
	for (const { key, raw, value } of docomoFields(trimmed.slice("MECARD:".length))) {
		switch (key) {
			case "N":
				card.name = formatDocomoCompoundName(raw);
				break;
			case "SOUND":
				card.reading = formatDocomoCompoundName(raw);
				break;
			case "TEL":
			case "TEL-AV":
				card.phones.push(value.trim());
				break;
			case "EMAIL":
				card.emails.push(value.trim());
				break;
			case "URL":
				card.urls.push(value.trim());
				break;
			case "ADR":
				card.address = value;
				break;
			case "ORG":
				card.org = value;
				break;
			case "NOTE":
				card.note = value;
				break;
		}
	}
	if (
		card.name ||
		card.reading ||
		card.phones.length ||
		card.emails.length ||
		card.urls.length ||
		card.address ||
		card.org ||
		card.note
	)
		return card;
	return { kind: "text", text: original };
}

function parseMatmsg(trimmed: string, original: string): QrPayload {
	for (const { key, value } of docomoFields(trimmed.slice("MATMSG:".length))) {
		if (key === "TO") return { kind: "email", address: value.trim() };
	}
	return { kind: "text", text: original };
}

function parseMailto(trimmed: string, original: string): QrPayload {
	const rest = trimmed.slice("mailto:".length);
	const qIdx = rest.indexOf("?");
	const rawRecipient = qIdx >= 0 ? rest.slice(0, qIdx) : rest;
	const address = decodeUriPart(rawRecipient).trim();
	if (address === "" || /\s/.test(address)) {
		return { kind: "text", text: original };
	}
	return { kind: "email", address };
}

function parseTel(trimmed: string, original: string): QrPayload {
	const { value, extension } = parseTelUri(trimmed);
	const base = value.trim();
	if (!base) return { kind: "text", text: original };
	const ext = extension.trim();
	const number = ext !== "" ? `${base} x${ext}` : base;
	return { kind: "phone", number };
}

const FACEBOOK_RESERVED = new Set([
	"pages",
	"groups",
	"events",
	"watch",
	"share",
	"sharer",
	"sharer.php",
	"login",
	"dialog",
	"hashtag",
	"marketplace",
	"reel",
	"reels",
	"stories",
]);

const INSTAGRAM_RESERVED = new Set([
	"p",
	"reel",
	"reels",
	"stories",
	"explore",
	"accounts",
	"direct",
	"tv",
	"about",
]);

const X_RESERVED = new Set([
	"i",
	"intent",
	"home",
	"explore",
	"search",
	"hashtag",
	"settings",
	"compose",
	"share",
	"messages",
	"notifications",
	"login",
]);

function pathSegments(pathname: string): string[] {
	return pathname
		.split("/")
		.map((s) => decodeUriPart(s).trim())
		.filter((s) => s !== "");
}

function stripLeadingTilde(s: string): string {
	return s.startsWith("~") ? s.slice(1) : s;
}

function stripLeadingAt(s: string): string {
	return s.startsWith("@") ? s.slice(1) : s;
}

function classifyUrl(urlObj: URL): { service: QrUrlService; handle: string } {
	const host = urlObj.hostname.toLowerCase().replace(/^www\./, "");
	const segs = pathSegments(urlObj.pathname);
	const s0 = segs[0] ?? "";
	const s1 = segs[1] ?? "";
	const s2 = segs[2] ?? "";
	const s3 = segs[3] ?? "";

	// LINE: line.me/ti/p/..., line.me/R/ti/p/..., page.line.me/<id>, lin.ee/<id>
	if (host === "line.me" || host.endsWith(".line.me")) {
		if (host === "page.line.me" && s0 !== "") {
			return { service: "line", handle: s0 };
		}
		if (s0.toLowerCase() === "r" && s1 === "ti" && s2 === "p" && s3 !== "") {
			return { service: "line", handle: stripLeadingTilde(s3) };
		}
		if (s0 === "ti" && s1 === "p" && s2 !== "") {
			return { service: "line", handle: stripLeadingTilde(s2) };
		}
		return { service: "line", handle: "" };
	}
	if (host === "lin.ee") {
		return { service: "line", handle: s0 };
	}

	// WeChat: u.wechat.com/<id>, weixin.qq.com/r/<id>, weixin.qq.com/q/<id>
	if (host === "u.wechat.com") {
		return { service: "wechat", handle: s0 };
	}
	if (host === "weixin.qq.com" || host.endsWith(".weixin.qq.com") || host === "wechat.com") {
		if ((s0 === "r" || s0 === "q") && s1 !== "") {
			return { service: "wechat", handle: s1 };
		}
		return { service: "wechat", handle: s0 };
	}

	// LinkedIn: linkedin.com/in/<handle>, linkedin.com/company/<handle>
	if (host === "linkedin.com" || host.endsWith(".linkedin.com")) {
		if ((s0 === "in" || s0 === "company" || s0 === "pub" || s0 === "school") && s1 !== "") {
			return { service: "linkedin", handle: s1 };
		}
		return { service: "linkedin", handle: "" };
	}

	// Facebook: facebook.com/<handle>, facebook.com/profile.php?id=..., fb.me/<handle>
	if (
		host === "facebook.com" ||
		host.endsWith(".facebook.com") ||
		host === "fb.com" ||
		host === "fb.me"
	) {
		if (s0.toLowerCase() === "profile.php") {
			const id = (urlObj.searchParams.get("id") ?? "").trim();
			return { service: "facebook", handle: id };
		}
		if (s0.toLowerCase() === "people" && s2 !== "") {
			return { service: "facebook", handle: s2 };
		}
		if (s0 !== "" && !FACEBOOK_RESERVED.has(s0.toLowerCase())) {
			return { service: "facebook", handle: stripLeadingAt(s0) };
		}
		return { service: "facebook", handle: "" };
	}

	// Instagram: instagram.com/<handle>, instagram.com/_u/<handle>
	if (host === "instagram.com" || host.endsWith(".instagram.com") || host === "instagr.am") {
		if (s0 === "_u" && s1 !== "") {
			return { service: "instagram", handle: stripLeadingAt(s1) };
		}
		if (s0 !== "" && !INSTAGRAM_RESERVED.has(s0.toLowerCase())) {
			return { service: "instagram", handle: stripLeadingAt(s0) };
		}
		return { service: "instagram", handle: "" };
	}

	// WhatsApp: wa.me/<number>, wa.me/qr/<code>, wa.me/message/<code>, api.whatsapp.com/send?phone=...
	if (host === "wa.me") {
		if ((s0.toLowerCase() === "qr" || s0.toLowerCase() === "message") && s1 !== "") {
			return { service: "whatsapp", handle: s1 };
		}
		return { service: "whatsapp", handle: s0 };
	}
	if (host === "whatsapp.com" || host.endsWith(".whatsapp.com")) {
		const phoneParam = (urlObj.searchParams.get("phone") ?? "").trim();
		if (phoneParam !== "") {
			return { service: "whatsapp", handle: phoneParam };
		}
		return { service: "whatsapp", handle: s0 !== "send" ? s0 : "" };
	}

	// Telegram: t.me/<handle>, t.me/s/<channel>, telegram.me/<handle>
	if (host === "t.me" || host === "telegram.me" || host === "telegram.dog") {
		if ((s0 === "s" || s0 === "joinchat") && s1 !== "") {
			return { service: "telegram", handle: stripLeadingAt(s1) };
		}
		if (s0 !== "" && s0 !== "addstickers" && s0 !== "share") {
			return { service: "telegram", handle: stripLeadingAt(s0) };
		}
		return { service: "telegram", handle: "" };
	}

	// X / Twitter: x.com/<handle>, twitter.com/<handle>
	if (
		host === "x.com" ||
		host.endsWith(".x.com") ||
		host === "twitter.com" ||
		host.endsWith(".twitter.com")
	) {
		if (s0 !== "" && !X_RESERVED.has(s0.toLowerCase())) {
			return { service: "x", handle: stripLeadingAt(s0) };
		}
		return { service: "x", handle: "" };
	}

	return { service: "web", handle: "" };
}

function parseHttpUrl(trimmed: string, original: string): QrPayload {
	if (/\s/.test(trimmed)) {
		return { kind: "text", text: original };
	}
	let parsed: URL;
	try {
		parsed = new URL(trimmed);
	} catch {
		return { kind: "text", text: original };
	}
	if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.hostname === "") {
		return { kind: "text", text: original };
	}
	const { service, handle } = classifyUrl(parsed);
	return {
		kind: "url",
		url: trimmed,
		service,
		handle,
	};
}

export function parseQrPayload(text: string): QrPayload {
	if (typeof text !== "string") {
		return { kind: "text", text: "" };
	}
	const trimmed = text.trim();
	if (trimmed === "") {
		return { kind: "text", text };
	}

	if (/^BEGIN:VCARD\b/i.test(trimmed)) {
		const cards = parseVCards(trimmed);
		if (cards.length > 0) {
			return { kind: "vcard", cards };
		}
		return { kind: "text", text };
	}

	if (/^MECARD:/i.test(trimmed)) {
		return parseMecard(trimmed, text);
	}

	if (/^MATMSG:/i.test(trimmed)) {
		return parseMatmsg(trimmed, text);
	}

	if (/^mailto:/i.test(trimmed)) {
		return parseMailto(trimmed, text);
	}

	if (/^tel:/i.test(trimmed)) {
		return parseTel(trimmed, text);
	}

	if (/^https?:\/\//i.test(trimmed)) {
		return parseHttpUrl(trimmed, text);
	}

	return { kind: "text", text };
}
