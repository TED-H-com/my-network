import { z } from "zod";
import { badRequest } from "../../../shared/errors.ts";
import { quadSchema } from "../../../shared/geometry.ts";
import { checkSize, WALLET } from "./limits.ts";

// PostgreSQL cannot store NUL. Reject it here on both backends, before matching.
const printable = z.string().refine((value) => !value.includes("\0"));
const text = printable.optional();
const instant = z.iso.datetime({ offset: true }).optional();
const contact = z.object({ type: text, value: printable });
const number = contact.extend({ ext: text });
const fields = z.object({
	fn: text,
	lastName: text,
	firstName: text,
	middleName: text,
	prefix: text,
	suffix: text,
	nameEn: text,
	surnameEn: text,
	givenNameEn: text,
	orgName: text,
	orgUnit: text,
	title: text,
	companyEn: text,
	departmentEn: text,
	titleEn: text,
	taxId: text,
	poBox: text,
	extendedAddress: text,
	streetAddress: text,
	locality: text,
	region: text,
	postalCode: text,
	country: text,
	phones: z.array(number).optional(),
	faxes: z.array(number).optional(),
	emails: z.array(contact).optional(),
	urls: z.array(contact).optional(),
	note: text,
	categories: text,
	background: text,
	companySummary: text,
	personalSummary: text,
	backgroundSources: z.array(z.object({ title: text, url: text })).optional(),
	emailSubject: text,
	emailBody: text,
	createdAt: instant,
	updatedAt: instant,
	timestamp: z.int().min(-8640000000000000).max(8640000000000000).optional(),
	originalImageFile: text,
	displayImageFile: text,
	thumbnailImageFile: text,
	originalImageBase64: text,
	imageBase64: text,
	cropQuad: quadSchema.nullish(),
	displayIsOriginal: z.boolean().optional(),
	photoEnhanced: z.boolean().optional(),
});

const header = z.object({
	version: z.int().nonnegative().optional(),
	exportedAt: instant,
	photoMode: z.enum(["with-original", "cropped-only"]).optional(),
});
export type Fields = Omit<z.infer<typeof fields>, "originalImageBase64" | "imageBase64">;
export interface SourceEntry {
	fields: Fields;
	original: Buffer | null;
	display: Buffer | null;
	notImported: string[];
}

function invalid() {
	return badRequest("Unrecognized 名片快手 backup shape", { reason: "wallet_shape" });
}
function record(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
function unwrap(value: unknown) {
	if (!record(value)) throw invalid();
	if (!("fields" in value || "cardData" in value)) return value;
	const { fields, cardData, ...outer } = value;
	const inner = fields ?? cardData;
	if (
		!record(inner) ||
		(fields !== undefined && cardData !== undefined) ||
		Object.keys(inner).some((key) => Object.hasOwn(outer, key))
	)
		throw invalid();
	return { ...outer, ...inner };
}

// A short JSON document can still contain millions of tiny arrays. Count structural
// separators outside quoted strings before allocating the parsed tree.
function decode(bytes: Uint8Array): unknown {
	checkSize(bytes.byteLength, WALLET.json, "data.json");
	let quoted = false;
	let items = 0;
	let members = 0;
	for (let i = 0; i < bytes.length; i++) {
		const c = bytes[i];
		if (quoted && c === 92) i++;
		else if (c === 34) quoted = !quoted;
		else if (!quoted && c === 58) members++;
		else if (!quoted && (c === 44 || c === 91 || c === 123)) items++;
	}
	checkSize(items, WALLET.items, "JSON structure");
	let root: unknown;
	try {
		root = JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(bytes));
	} catch {
		throw invalid();
	}
	// In valid JSON each unquoted colon introduces one object member. JSON.parse
	// collapses repeated keys (including escape aliases), so any deficit is fatal.
	// Iterative traversal keeps even deeply nested unknown fields off the call stack.
	const pending = [root];
	while (pending.length) {
		const value = pending.pop();
		if (Array.isArray(value)) {
			for (const child of value) pending.push(child);
		} else if (record(value)) {
			for (const child of Object.values(value)) {
				members--;
				pending.push(child);
			}
		}
	}
	if (members) throw badRequest("Repeated JSON member", { reason: "wallet_duplicate_member" });
	return root;
}

export function parseWallet(
	bytes: Uint8Array,
	maxPhoto: number,
	expandedBytes = bytes.byteLength,
): SourceEntry[] {
	const root = decode(bytes);
	let cards: unknown = root;
	if (record(root)) {
		if (root.app !== undefined && root.app !== "名片快手")
			throw badRequest("This backup belongs to another app", { reason: "wallet_app" });
		if (typeof root.version === "number" && root.version > 4)
			throw badRequest("名片快手 backup version above 4", {
				reason: "wallet_version",
				limit: 4,
				version: root.version,
			});
		if (!header.safeParse(root).success) throw invalid();
		cards = root.cards;
	}
	if (!Array.isArray(cards)) throw invalid();
	checkSize(cards.length, WALLET.cards, "cards");
	function picture(value: string | undefined) {
		if (!value) return null;
		const raw = value.replace(/^data:image\/(?:jpeg|png|webp);base64,/i, "");
		const size = Buffer.byteLength(raw, "base64");
		checkSize(size, maxPhoto, "picture");
		expandedBytes += size;
		checkSize(expandedBytes, WALLET.expanded, "expanded bytes");
		const data = Buffer.from(raw, "base64");
		if (!data.length || data.toString("base64") !== raw) throw invalid();
		return data;
	}
	let categories = 0;
	return cards.map((value) => {
		const input = unwrap(value);
		const parsed = fields.safeParse(input);
		if (!parsed.success || !Object.keys(parsed.data).length) throw invalid();
		const { originalImageBase64, imageBase64, ...data } = parsed.data;
		// Category lists live inside strings and bypass the JSON structure count.
		for (const _ of (data.categories ?? "").matchAll(/[^、]+/gu)) {
			checkSize(++categories, WALLET.items, "categories");
		}
		if ((originalImageBase64 && data.originalImageFile) || (imageBase64 && data.displayImageFile))
			throw invalid();
		return {
			fields: data,
			original: picture(originalImageBase64),
			display: picture(imageBase64),
			notImported: Object.keys(input).filter((key) => !Object.hasOwn(fields.shape, key)),
		};
	});
}
