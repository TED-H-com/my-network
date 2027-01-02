import { expect, it } from "vitest";
import { qrFields } from "./qr.ts";

it("reads folded vCard and skips image links and second card", () => {
	expect(
		qrFields([
			"BEGIN:VCARD\r\nFN:王小明\r\nFN:David \r\n Wang\r\nORG:A\\, B;Office\r\nTEL;TYPE=work:tel:+1234567890\r\nPHOTO:https://invalid.example/photo\r\nEND:VCARD\r\nBEGIN:VCARD\r\nEMAIL:other@example.org",
		]),
	).toEqual({
		name: "王小明",
		nameLatin: "David Wang",
		companyLatin: "A, B",
		phone: "+1234567890",
	});
});
it("keeps MECARD name order and ignores unsafe links", () => {
	expect(qrFields(["MECARD:N:Lin,Jamie;TEL:1234567;URL:javascript:test;;"])).toEqual({
		nameLatin: "Jamie Lin",
		phone: "1234567",
	});
	expect(qrFields(["MECARD:N:林,東;;"])).toEqual({ name: "林東" });
});

it("never suggests a fax as the phone number", () => {
	expect(
		qrFields(["BEGIN:VCARD\nTEL;TYPE=work,fax:0000000\nTEL;TYPE=work:1234567\nEND:VCARD"]),
	).toEqual({ phone: "1234567" });
});
