import { expect, it } from "vitest";
import { matchingGoogle } from "./entries.ts";

it("keeps a Google-only deletion visible when an equal local email has a new ID", () => {
	const email = { type: "work", value: "wang@example.com" };
	const before = { mine: [email], google: [email], contactIds: ["old"] };
	expect(matchingGoogle("emailAddresses", before, [{ ...email }], [], ["new"])).toEqual([email]);
	expect(matchingGoogle("emailAddresses", before, [], [], [])).toEqual([]);
});
