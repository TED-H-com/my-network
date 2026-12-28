import { expect, it } from "vitest";
import { emptyExtraction } from "../../shared/extraction.ts";
import { finishExtraction } from "../extract/validate.ts";
import { expectedCardSchema, scoreCard } from "./index.ts";

it("justifies a blank shared address only for the unread script", () => {
	const expected = expectedCardSchema.parse({
		sharedContacts: [{ kind: "address", value: "臺北市範例路一號" }],
	});
	const raw = emptyExtraction();
	raw.sharedContacts.push({ kind: "address", label: "", value: "", valueLatin: "", extension: "" });
	raw.uncertain = [{ path: "sharedContacts[0].value", reason: "反光" }];
	const reading = finishExtraction(raw);
	expect(reading.uncertain).toEqual(raw.uncertain);
	const result = scoreCard(expected, reading);
	expect(result.facts).toEqual([
		{
			group: "address",
			side: "local",
			expected: "臺北市範例路一號",
			actual: null,
			outcome: "missing",
		},
	]);
	expect(result.uncertain).toEqual({ marked: 1, justified: 1 });
	expect(
		scoreCard(
			expectedCardSchema.parse({
				sharedContacts: [{ kind: "address", valueLatin: "1 Example Rd" }],
			}),
			reading,
		).uncertain,
	).toEqual({ marked: 1, justified: 0 });
});

it("does not count an uncertain empty extension as a missing phone number", () => {
	const expected = expectedCardSchema.parse({
		sharedContacts: [{ kind: "phone", value: "0223456789" }],
	});
	const raw = emptyExtraction();
	raw.sharedContacts.push({ kind: "phone", label: "", value: "", valueLatin: "", extension: "" });
	raw.uncertain = [{ path: "sharedContacts[0].extension", reason: "分機不清楚" }];
	expect(scoreCard(expected, finishExtraction(raw)).uncertain).toEqual({ marked: 1, justified: 0 });
});
