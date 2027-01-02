import { expect, it } from "vitest";
import { parseImportFile } from "../../../src/server/import/index.ts";
import { renderDigitalCard } from "../../../src/server/print/digital-card.ts";
import { fillRole } from "./applyRead.ts";
import {
	asPerson,
	blankContact,
	blankRole,
	contactSchema,
	privateTransfer,
	productId,
	searchKey,
	vcards,
	webLink,
} from "./contacts.ts";
import { makeBackup, readBackup } from "./storage.ts";

function sample() {
	const p = blankContact(true);
	p.name = "林雲";
	p.nameLatin = "Alex Lin";
	p.note = "Private meeting\n手寫備註";
	p.roles = [
		{
			...blankRole(),
			company: "大東",
			title: "設計師",
			companyLatin: "Spring",
			website: "www.example.org",
			phone: "02-12345678 分機 123",
		},
		{ ...blankRole(), company: "Board", email: "board@example.org" },
	];
	return p;
}
it("keeps private notes, internal IDs, photos and other roles out of shared vCards", () => {
	const p = sample();
	const cards = vcards([p], "zh-TW");
	expect(cards.match(/BEGIN:VCARD/g)).toHaveLength(2);
	expect(cards).toContain("FN:林雲 Alex Lin");
	expect(cards).toContain("https://www.example.org/");
	expect(cards).toContain("分機 123");
	expect(cards).not.toContain(p.id);
	expect(cards).not.toContain("Private meeting");
	expect(cards).not.toContain("手寫備註");
	const role = p.roles[0];
	if (!role) throw new Error("Missing role");
	const card = renderDigitalCard(asPerson(p), role.id, {
		template: "classic",
		script: "both",
		size: "90x54",
		accent: "#1e3a8a",
		productId,
		language: "zh-TW",
	});
	expect(card.qrText).toContain("Alex Lin");
	expect(card.qrText).not.toContain("board@example.org");
	expect(card.svg).not.toContain("手寫備註");
	expect(searchKey(p)).toContain("0212345678");
	expect(searchKey(p)).toContain("林云");
	expect(searchKey(p)).toContain("privatemeeting");
});
it("rejects empty contacts, multiline names and non-web links", () => {
	expect(contactSchema.safeParse(blankContact()).success).toBe(false);
	expect(contactSchema.safeParse({ ...sample(), name: "Name\nwrong line" }).success).toBe(false);
	expect(webLink("javascript:alert(1)")).toBe(null);
	expect(webLink("ftp://example.org")).toBe(null);
	expect(webLink("https://test:password@example.com")).toBe(null);
	expect(webLink("http://example.org")).toBe("http://example.org/");
});
it("round trips a bilingual backup with a photo, including chunked reads", async () => {
	const p = sample();
	const bytes = new Uint8Array(100000);
	bytes.set([255, 216, 255]);
	bytes.set([255, 217], bytes.length - 2);
	const photo = new Blob([bytes], { type: "image/jpeg" });
	p.roles.push({ ...blankRole(), photo, back: photo });
	const file = await makeBackup([p]);
	const rows = await readBackup(file);
	expect(rows).toEqual([p]);
	expect(await rows[0]?.roles[2]?.photo?.arrayBuffer()).toEqual(bytes.buffer);
});
it("rejects duplicate IDs, non-JPEG payloads and partial backups before writing", async () => {
	const p = sample();
	await expect(readBackup(await makeBackup([p, p]))).rejects.toThrow();
	const file = await makeBackup([p, sample()]);
	await expect(readBackup(file.slice(0, -16))).rejects.toThrow();
	p.roles.push({ ...blankRole(), photo: new Blob(["wrong"]) });
	await expect(readBackup(await makeBackup([p]))).rejects.toThrow();
});

it("fills missing bilingual work details and keeps corrected numbers on a back scan", () => {
	const r = fillRole(
		{ ...blankRole(), email: "correct@example.org" },
		{ title: "顧問", phone: "+886 912 555 444", email: "wrong@example.org" },
		"Sales Director\n12 Main Street, Boston\n台北市大安區信義路 7 號\n02 2345 6789",
		[],
	);
	expect(r).toMatchObject({
		title: "顧問",
		titleLatin: "Sales Director",
		email: "correct@example.org",
		mobile: "+886 912 555 444",
		phone: "02 2345 6789",
		address: "台北市大安區信義路 7 號",
		addressLatin: "12 Main Street, Boston",
	});
	expect(
		fillRole(blankRole(), { phone: "+1 123 456 7890" }, "", [
			"BEGIN:VCARD\nTEL;TYPE=CELL:+1 123 456 7890\nEND:VCARD",
		]),
	).toMatchObject({ mobile: "+1 123 456 7890" });
});

it.each(["zh-TW", "en"] as const)(
	"transfers a %s contact with both roles, notes and an extension to Desktop or Server",
	(language) => {
		const row = sample();
		const primary = row.roles[0];
		if (!primary) throw new Error("Missing role");
		primary.titleLatin = "Designer";
		primary.address = "台北市大安路 1 號";
		primary.addressLatin = "1 Daan Road, Taipei";
		primary.photo = new Blob(["private front"]);
		primary.back = new Blob(["private back"]);
		const text = privateTransfer([row], language);
		expect(text).toContain("VERSION:4.0");
		expect(text).toContain("X-MYNETWORK-METADATA:");
		expect(text).not.toContain("PHOTO");
		const file = parseImportFile(Buffer.from(text));
		expect(file.contacts).toHaveLength(1);
		const [contact] = file.contacts;
		expect(contact?.note).toBe(row.note);
		expect(contact?.photo).toBeNull();
		expect(contact?.skipped).toEqual([]);
		expect(contact?.draft.person.name).toEqual({ local: "林雲", latin: "Alex Lin" });
		expect(contact?.draft.identities).toMatchObject([
			{
				isPrimary: true,
				organization: { local: "大東", latin: "Spring" },
				titles: [{ local: "設計師", latin: "Designer" }],
				contacts: [
					{ kind: "phone", extension: "123", value: primary.phone },
					{ kind: "website" },
					{ kind: "address", value: primary.address, valueLatin: primary.addressLatin },
				],
			},
			{ isPrimary: false, contacts: [{ kind: "email", value: "board@example.org" }] },
		]);
	},
);
