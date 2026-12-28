import { expect, it } from "vitest";
import { finishTags } from "./tags.ts";

it("skips punctuation-only vocabulary entries and still reuses later tags", () => {
	const known = { name: "半導體", category: "industry" } as const;
	const suggestions = {
		tags: [
			{ name: "—", category: "region" },
			{ name: "半 导 体", category: "expertise" },
		],
	};
	expect(
		finishTags(suggestions, {
			vocabulary: [{ name: "!!!", category: "industry" }, known],
			carried: [],
			organizations: [],
		}),
	).toEqual([known]);
});
