import { expect, it } from "vitest";
import { checkTaxId, cleanTaxId, isTaxLabel, printedTaxId } from "./tax-id.ts";

it.each([
	["04595257", 40, true],
	["04595252", 35, true],
	["10458575", 20, true],
	["10458574", 19, true],
	["10458570", 15, true],
	["04595253", 36, false],
	["04595251", 34, false],
	["10458572", 17, false],
] as const)("checks the published arithmetic for %s", (value, total, passes) => {
	// Independent decimal addition, counting the seventh-position 28 as zero here.
	const sum = Array.from(value, (d, i) =>
		i === 6 && d === "7"
			? 0
			: Array.from(String(Number(d) * Number("12121241"[i])), Number).reduce((a, b) => a + b, 0),
	).reduce((a, b) => a + b, 0);
	expect(sum).toBe(total);
	expect(sum % 5 === 0 || (value[6] === "7" && (sum + 1) % 5 === 0)).toBe(passes);
	expect(checkTaxId(value)).toBe(passes ? "ok" : "checksum");
});

it("cleans only full-width digits and intervening spaces and hyphens", () => {
	expect(cleanTaxId("０４５９ -５ ２５７")).toBe("04595257");
	expect(cleanTaxId("-Ａ-０４.X ５! ")).toBe("-Ａ-04.X 5! ");
	for (const value of ["", "0459525", "045952570", "0459525Z", "０４５９５２５７"])
		expect(checkTaxId(value)).toBe("length");
});

it("accepts only whole, labelled lines", () => {
	for (const label of [
		"統編",
		"統一編號：",
		"統編 : ",
		"Tax ID: ",
		"tax id ",
		"VAT No.",
		"vat no.：",
	])
		expect(printedTaxId(`${label}０４５９-５２５７`)).toBe("04595257");
	for (const line of [
		"04595257",
		"No. 04595257",
		"VAT 04595257",
		"統編 04595257 店",
		"統編: A04595257",
		"統編 04595257-",
		"Tax ID:",
	])
		expect(printedTaxId(line)).toBeNull();
});

it("knows the same labels on their own, with or without a colon", () => {
	for (const label of ["統一編號", " 統編 ", "統編：", "Tax ID:", "tax id", "VAT No.", "vat no. :"])
		expect(isTaxLabel(label)).toBe(true);
	for (const label of ["", "統編號", "公司統編", "VAT", "VAT No", "Tax ID no.", "統編 04595257"])
		expect(isTaxLabel(label)).toBe(false);
});
