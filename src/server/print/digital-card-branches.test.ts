import { expect, it } from "vitest";
import { contact, person, role, title } from "../../../test/helpers/person-detail.ts";
import { bilingual } from "../../shared/bilingual.ts";
import { digitalCardOf, renderDigitalCard } from "./digital-card.ts";

const options = {
	language: "zh-TW",
	productId: "-//My Network//EN",
	template: "classic",
	accent: "#123abc",
	size: "90x54",
	script: "both",
} as const;

it("prints a normalized mobile on a title-only card and retains it in the smallest QR", () => {
	const record = person({
		name: bilingual("王大明"),
		identities: [
			role({
				organization: null,
				department: bilingual(),
				titles: [title("經理", "")],
				contacts: [
					contact("email", "ming@example.test"),
					contact("mobile", "", { normalized: "+886912345678" }),
					contact("phone", "0223456789", { label: "辦公室".repeat(200) }),
				],
			}),
		],
	});
	const card = digitalCardOf(record, "a", options);
	expect(card.organization).toEqual(bilingual());
	expect(card.contacts[1]?.value).toBe("+886912345678");
	const printed = renderDigitalCard(record, "a", options);
	expect(printed.qr).toBe("reduced:other-contacts");
	expect(printed.qrText.split("\r\n")).toEqual([
		"BEGIN:VCARD",
		"VERSION:3.0",
		"N:王大明;;;;",
		"FN:王大明",
		"TITLE:經理",
		"EMAIL;TYPE=INTERNET,WORK:ming@example.test",
		"TEL;TYPE=CELL:+886912345678",
		"END:VCARD",
		"",
	]);
	expect(printed.svg).toContain("+886912345678");
});

it("propagates portrait validation errors during QR rendering", () => {
	const record = person({ identities: [role()] });
	expect(() => renderDigitalCard(record, "a", { ...options, portrait: new Uint8Array() })).toThrow(
		expect.objectContaining({
			code: "bad_request",
			message: "Portrait must be a JPEG, PNG or WebP data URL",
		}),
	);
});
