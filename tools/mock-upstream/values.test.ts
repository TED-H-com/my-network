import { describe, expect, it } from "vitest";
import { z } from "zod";
import { cardExtractionSchema } from "../../src/shared/extraction.ts";
import { SAMPLE_MINIMAL, SAMPLE_SCHEMA, testImage } from "./testkit.ts";
import {
	asArray,
	asRecord,
	asString,
	decodeBase64,
	minimalValue,
	readInlineImage,
	sniffImageType,
	splitDataUrl,
} from "./values.ts";

describe("narrowing helpers", () => {
	it("asRecord accepts plain objects only", () => {
		const object = { a: 1 };
		expect(asRecord(object)).toBe(object);
		expect(asRecord([1])).toBeNull();
		expect(asRecord(null)).toBeNull();
		expect(asRecord("text")).toBeNull();
		expect(asRecord(undefined)).toBeNull();
	});

	it("asArray returns the array, or an empty one for anything else", () => {
		const list = [1, 2];
		expect(asArray(list)).toBe(list);
		expect(asArray({ length: 2 })).toEqual([]);
		expect(asArray("ab")).toEqual([]);
		expect(asArray(undefined)).toEqual([]);
	});

	it("asString returns strings, including the empty one, and null otherwise", () => {
		expect(asString("")).toBe("");
		expect(asString("x")).toBe("x");
		expect(asString(1)).toBeNull();
		expect(asString(null)).toBeNull();
	});
});

describe("minimalValue", () => {
	it("builds the smallest value for a schema with every construct the product uses", () => {
		expect(minimalValue(SAMPLE_SCHEMA)).toEqual(SAMPLE_MINIMAL);
	});

	it("keeps the property order of the schema", () => {
		const schema = {
			type: "object",
			properties: { zeta: { type: "string" }, alpha: { type: "string" } },
			required: ["alpha", "zeta"],
		};
		expect(Object.keys(minimalValue(schema) as Record<string, unknown>)).toEqual(["zeta", "alpha"]);
	});

	it("leaves optional properties out", () => {
		const schema = {
			type: "object",
			properties: { kept: { type: "boolean" }, dropped: { type: "string" } },
			required: ["kept"],
		};
		expect(minimalValue(schema)).toEqual({ kept: false });
	});

	it("treats a schema with properties and no type as an object", () => {
		expect(minimalValue({ properties: { a: { type: "integer" } }, required: ["a"] })).toEqual({
			a: 0,
		});
	});

	it("picks the first enum member, whatever its type", () => {
		expect(minimalValue({ type: "string", enum: ["90", "0"] })).toBe("90");
		expect(minimalValue({ enum: [3, 1] })).toBe(3);
	});

	it("returns a const as it stands", () => {
		expect(minimalValue({ const: "fixed" })).toBe("fixed");
		expect(minimalValue({ const: null })).toBeNull();
	});

	it("follows the first alternative of anyOf and oneOf", () => {
		expect(minimalValue({ anyOf: [{ type: "boolean" }, { type: "string" }] })).toBe(false);
		expect(minimalValue({ oneOf: [{ type: "array", items: { type: "string" } }] })).toEqual([]);
	});

	it("uses the first entry of a type list", () => {
		expect(minimalValue({ type: ["string", "null"] })).toBe("");
	});

	it("fills arrays up to minItems and no further", () => {
		expect(minimalValue({ type: "array", items: { type: "string" } })).toEqual([]);
		expect(minimalValue({ type: "array", items: { type: "number" }, minItems: 2 })).toEqual([0, 0]);
	});

	it("uses zero for numbers and integers", () => {
		expect(minimalValue({ type: "number" })).toBe(0);
		expect(minimalValue({ type: "integer" })).toBe(0);
	});

	it("yields null for what it cannot resolve", () => {
		expect(minimalValue({ $ref: "#/$defs/thing" })).toBeNull();
		expect(minimalValue({ type: "null" })).toBeNull();
		expect(minimalValue({})).toBeNull();
		expect(minimalValue("not a schema")).toBeNull();
		expect(minimalValue(undefined)).toBeNull();
	});

	it("produces a value the product's own extraction schema accepts", () => {
		const schema = z.toJSONSchema(cardExtractionSchema);
		const parsed = cardExtractionSchema.safeParse(minimalValue(schema));
		expect(parsed.success).toBe(true);
	});
});

describe("decodeBase64", () => {
	it("decodes padded and unpadded-length input", () => {
		expect(decodeBase64("aGVsbG8=")?.toString("utf8")).toBe("hello");
		expect(decodeBase64("aGVsbG8h")?.toString("utf8")).toBe("hello!");
		expect(decodeBase64("YQ==")?.toString("utf8")).toBe("a");
	});

	it("round-trips real image bytes", async () => {
		const image = await testImage("image/png");
		const decoded = decodeBase64(Buffer.from(image.bytes).toString("base64"));
		expect(decoded?.equals(Buffer.from(image.bytes))).toBe(true);
	});

	it("rejects what a lenient decoder would repair", () => {
		expect(decodeBase64("")).toBeNull();
		expect(decodeBase64("aGVsbG8")).toBeNull();
		expect(decodeBase64("aGVs bG8=")).toBeNull();
		expect(decodeBase64("aGVsbG8=\n")).toBeNull();
		expect(decodeBase64("aGV_bG8-")).toBeNull();
		expect(decodeBase64("a===")).toBeNull();
		expect(decodeBase64("=aGVsbG8")).toBeNull();
		expect(decodeBase64("data:image/png;base64,aGVsbG8=")).toBeNull();
	});

	it("rejects values that are not strings", () => {
		expect(decodeBase64(undefined)).toBeNull();
		expect(decodeBase64(1234)).toBeNull();
		expect(decodeBase64(Buffer.from("aGVsbG8="))).toBeNull();
	});
});

describe("sniffImageType", () => {
	it("recognises real JPEG, PNG and WebP files", async () => {
		const [jpeg, png, webp] = await Promise.all([
			testImage("image/jpeg"),
			testImage("image/png"),
			testImage("image/webp"),
		]);
		expect(sniffImageType(Buffer.from(jpeg.bytes))).toBe("image/jpeg");
		expect(sniffImageType(Buffer.from(png.bytes))).toBe("image/png");
		expect(sniffImageType(Buffer.from(webp.bytes))).toBe("image/webp");
	});

	it("recognises a GIF by its header", () => {
		expect(sniffImageType(Buffer.from("GIF89a\u0001\u0000\u0001\u0000", "latin1"))).toBe(
			"image/gif",
		);
	});

	it("returns null for other bytes, however short", () => {
		expect(sniffImageType(Buffer.from("plain text, not an image"))).toBeNull();
		expect(sniffImageType(Buffer.from("RIFF1234WAVEfmt ", "latin1"))).toBeNull();
		expect(sniffImageType(Buffer.from([0xff, 0xd8]))).toBeNull();
		expect(sniffImageType(Buffer.alloc(0))).toBeNull();
	});
});

describe("readInlineImage", () => {
	const accepted = ["image/jpeg", "image/png", "image/heic"];

	it("accepts a real image under its own media type and reports its decoded size", async () => {
		const image = await testImage("image/jpeg");
		const data = Buffer.from(image.bytes).toString("base64");
		expect(readInlineImage("image/jpeg", data, accepted)).toEqual({
			mediaType: "image/jpeg",
			bytes: image.bytes.byteLength,
		});
	});

	it("rejects a media type that is not accepted or not a string", async () => {
		const image = await testImage("image/webp");
		const data = Buffer.from(image.bytes).toString("base64");
		expect(readInlineImage("image/webp", data, accepted)).toBe(
			"unsupported image media type; expected one of image/jpeg, image/png, image/heic",
		);
		expect(readInlineImage(undefined, data, accepted)).toMatch(/^unsupported image media type/);
	});

	it("rejects data that is not strict base64", () => {
		expect(readInlineImage("image/png", "not base64!", accepted)).toBe(
			"image data is not valid base64",
		);
		expect(readInlineImage("image/png", undefined, accepted)).toBe(
			"image data is not valid base64",
		);
	});

	it("rejects bytes that contradict the media type", async () => {
		const png = await testImage("image/png");
		const data = Buffer.from(png.bytes).toString("base64");
		expect(readInlineImage("image/jpeg", data, accepted)).toBe(
			"image data is image/png but the media type says image/jpeg",
		);
	});

	it("takes the caller's word for formats it cannot recognise", () => {
		const data = Buffer.from("bytes of a format without a known signature").toString("base64");
		expect(readInlineImage("image/heic", data, accepted)).toEqual({
			mediaType: "image/heic",
			bytes: 43,
		});
	});
});

describe("splitDataUrl", () => {
	it("splits a base64 data URL into media type and payload", () => {
		expect(splitDataUrl("data:image/png;base64,aGVsbG8=")).toEqual({
			mediaType: "image/png",
			data: "aGVsbG8=",
		});
	});

	it("keeps a payload that spans lines, for the base64 check to judge", () => {
		expect(splitDataUrl("data:image/jpeg;base64,aGVs\nbG8=")?.data).toBe("aGVs\nbG8=");
	});

	it("returns null for other URLs and other values", () => {
		expect(splitDataUrl("https://example.com/card.png")).toBeNull();
		expect(splitDataUrl("data:image/png,rawbytes")).toBeNull();
		expect(splitDataUrl("data:;base64,aGVsbG8=")).toBeNull();
		expect(splitDataUrl(undefined)).toBeNull();
		expect(splitDataUrl({ url: "data:image/png;base64,aGVsbG8=" })).toBeNull();
	});
});
