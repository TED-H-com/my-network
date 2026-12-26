import { expect, it } from "vitest";
import { contact, person, role } from "../../../test/helpers/person-detail.ts";
import { EXPORT_FORMAT, EXPORT_VERSION, parseJsonExport, toJsonExport } from "./json.ts";

const meta = { exportedAt: "2026-06-01T12:34:56Z", appVersion: "1.2.3" };
const envelope = { format: EXPORT_FORMAT, version: EXPORT_VERSION, ...meta, people: [] };
const badRequest = expect.objectContaining({ name: "AppError", code: "bad_request" });

it("round trips the versioned envelope, nested contacts and an empty export", () => {
	const people = [
		person({
			identities: [
				role({ contacts: [contact("address", "街道;\r\n😀", { valueLatin: "Street" })] }),
			],
		}),
		person({ id: "second" }),
	];
	const text = toJsonExport(people, meta);
	expect(JSON.parse(text)).toEqual({ format: "my-network.export", version: 1, ...meta, people });
	expect(parseJsonExport(text)).toEqual({ ...meta, people });
	expect(parseJsonExport(toJsonExport([], meta))).toEqual({ ...meta, people: [] });
});
it("rejects malformed JSON, incorrect metadata, foreign envelopes and invalid nested models", () => {
	for (const text of [
		"",
		"{",
		"null",
		"[]",
		"{}",
		...[
			{ format: "other" },
			{ version: 2 },
			{ version: "1" },
			{ exportedAt: "  " },
			{ appVersion: null },
			{ extra: true },
			{ people: {} },
			{ people: [{ ...person(), status: "wrong" }] },
			{
				people: [
					{
						...person(),
						identities: [{ ...role(), contacts: [{ ...contact("phone", "123"), kind: "bogus" }] }],
					},
				],
			},
		].map((change) => JSON.stringify({ ...envelope, ...change })),
	])
		expect(() => parseJsonExport(text)).toThrowError(badRequest);
	for (const change of [{ exportedAt: "" }, { appVersion: "  " }])
		expect(() => toJsonExport([], { ...meta, ...change })).toThrowError(badRequest);
});
