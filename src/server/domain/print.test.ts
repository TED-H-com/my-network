import { PDFDocument, PDFName, PDFNumber, PDFRawStream } from "pdf-lib";
import sharp from "sharp";
import { afterEach, beforeEach, expect, it } from "vitest";
import { embedding, insertFace, insertPhoto } from "../../../test/helpers/faces.ts";
import { renderTestCard } from "../../../test/helpers/images.ts";
import { contact, identity, person } from "../../../test/helpers/people.ts";
import { createTestRuntime, type TestRuntime } from "../../../test/helpers/runtime.ts";
import { cardSvgQuerySchema, scanSheetQuerySchema } from "../../shared/api.ts";
import { bilingual } from "../../shared/bilingual.ts";
import { saveBlob } from "../blobs/blobs.ts";
import type { AppContext } from "../context.ts";
import { identityVCard, parseVCards } from "../export/vcard.ts";
import { cardSvgToPng } from "../print/card-png.ts";
import { decodeCodes } from "../qr/decode.ts";
import { createCard } from "./cards.ts";
import { savePerson } from "./people.ts";
import { digitalCardOf, renderIdentityCard, scanSheet } from "./print.ts";

let runtime: TestRuntime;
let ctx: AppContext;
beforeEach(async () => {
	runtime = await createTestRuntime();
	ctx = runtime.ctx;
});
afterEach(async () => runtime.dispose());

async function twoRoles() {
	const first = identity(
		bilingual("海洋", "Ocean"),
		[bilingual("經理", "Manager"), bilingual("董事", "Director")],
		{
			isPrimary: true,
			contacts: [
				contact("email", "wang@ocean.example"),
				contact("phone", "02 2345 6789 分機 23"),
				contact("line", "wang", { label: "LINE ID" }),
				contact("email", "old@example.com", { status: "retired" }),
			],
			department: bilingual("業務", "Sales"),
		},
	);
	first.titles.push({ id: null, title: bilingual("前任", "Retired"), isCurrent: false });
	const second = identity(bilingual("山林", "Forest"), [bilingual("會長", "President")], {
		contacts: [contact("address", "臺北市", { valueLatin: "Taipei" })],
	});
	const edit = person(bilingual("王大明", "David Wang"), {
		reading: "Wang Da Ming",
		identities: [first, second],
		contacts: [contact("email", "personal@example.com")],
		note: "Private note",
	});
	return savePerson(ctx, null, { edit, baseUpdatedAt: null }, "owner");
}

it("keeps printed roles separate and decodes both rasterised QR codes to their exact public vCards", async () => {
	const saved = await twoRoles();
	expect(saved.identities).toHaveLength(2);
	for (const role of saved.identities) {
		const card = digitalCardOf(saved, role.id, { language: "zh-TW" });
		expect(card.name).toEqual(saved.name);
		expect(card.reading).toBe(saved.reading);
		expect(card.department).toEqual(role.department);
		expect(card.contacts.map((c) => c.kind)).toEqual(
			role.isPrimary ? ["email", "phone", "line"] : ["address"],
		);
		expect(card.titles.map((t) => t.latin)).toEqual(
			role.isPrimary ? ["Manager", "Director"] : ["President"],
		);
		const { svg, overflow, qr } = await renderIdentityCard(
			ctx,
			saved.id,
			role.id,
			cardSvgQuerySchema.parse({}),
		);
		expect(overflow).toEqual([]);
		expect(qr).toBe("full");
		expect(svg).toContain("王大明");
		expect(svg).toContain("David Wang");
		if (role.isPrimary) expect(svg).toContain("電話 02 2345 6789 #23");
		expect(svg).toContain(role.isPrimary ? "LINE ID wang" : "地址 臺北市  Taipei");
		for (const text of ["Ocean", "海洋", "Manager", "董事", "wang@ocean.example"])
			expect(svg.includes(text)).toBe(role.isPrimary);
		for (const text of ["Forest", "山林", "President", "會長", "Taipei"])
			expect(svg.includes(text)).toBe(!role.isPrimary);
		const expected = identityVCard(saved, role.id, {
			version: "3.0",
			audience: "public",
			prefer: "local",
			productId: "My Network",
		});
		expect(card.qrText).toBe(expected);
		const [parsed] = parseVCards(expected);
		if (!parsed) throw new Error("Missing vCard");
		// Compare every work contact against the values printed for this role.
		expect(parsed.emails.map((c) => c.value)).toEqual(
			card.contacts.filter((c) => c.kind === "email").map((c) => c.value),
		);
		expect(parsed.phones.map((c) => c.value)).toEqual(role.isPrimary ? ["+886223456789"] : []);
		expect(parsed.urls.map((c) => c.value)).toEqual(
			card.contacts.filter((c) => c.kind === "line").map((c) => `https://line.me/ti/p/~${c.value}`),
		);
		expect(parsed.addresses.map((c) => c.street)).toEqual(
			card.contacts.filter((c) => c.kind === "address").flatMap((c) => [c.value, c.valueLatin]),
		);
		expect(parsed.socials).toEqual([]);
		for (const privateText of [
			"personal@example.com",
			"old@example.com",
			"Retired",
			"Private note",
		]) {
			expect(svg).not.toContain(privateText);
			expect(expected).not.toContain(privateText);
		}
		const png = await cardSvgToPng(svg, 600);
		expect(await decodeCodes(png)).toEqual([{ format: "QRCode", text: expected }]);
	}
});

it("adds only a confirmed avatar and only on request", async () => {
	const saved = await twoRoles();
	const id = saved.identities[0]?.id ?? "";
	const svg = async (photo: string) =>
		(await renderIdentityCard(ctx, saved.id, id, cardSvgQuerySchema.parse({ photo }))).svg;
	const photoId = await insertPhoto(ctx, { personId: saved.id, shade: 50 });
	expect(await svg("1")).not.toContain("<image");
	await insertFace(ctx, embedding({ 0: 1 }), { personId: saved.id, photoId });
	expect(await svg("0")).not.toContain("<image");
	const data = /data:image\/jpeg;base64,([^"]+)/.exec(await svg("1"))?.[1];
	expect(await sharp(Buffer.from(data ?? "", "base64")).metadata()).toMatchObject({
		format: "jpeg",
		width: 64,
		height: 64,
	});
});

it("uses the flattened sides in request order, falling back independently to the original", async () => {
	const first = await createCard(ctx, {
		front: await renderTestCard({ width: 710 }),
		back: await renderTestCard({ width: 720 }),
	});
	const second = await createCard(ctx, { front: await renderTestCard({ width: 730 }) });
	const bytes = await renderTestCard({ width: 610 });
	const cropped = await saveBlob(ctx, ctx.db, { bytes, mime: "image/jpeg" });
	await ctx.db
		.updateTable("card_image")
		.set({ cropped_sha: cropped })
		.where("card_id", "=", first.id)
		.where("side", "=", "front")
		.execute();
	const widths = async (backs: string) => {
		const { pdf } = await scanSheet(
			ctx,
			scanSheetQuerySchema.parse({ cards: `${second.id},${first.id}`, backs }),
		);
		const doc = await PDFDocument.load(pdf);
		return doc.context
			.enumerateIndirectObjects()
			.flatMap(([, obj]) =>
				obj instanceof PDFRawStream && obj.dict.get(PDFName.of("Subtype")) === PDFName.of("Image")
					? [obj.dict.lookup(PDFName.of("Width"), PDFNumber).asNumber()]
					: [],
			);
	};
	expect(await widths("none")).toEqual([730, 610]);
	expect(await widths("beside")).toEqual([730, 610, 720]);
});
