import { expect, it } from "vitest";
import { errorFromResponse } from "../data/client.ts";
import { shouldRetry } from "./App.tsx";

it("retries a busy query twice", () => {
	const error = errorFromResponse(503, { error: { code: "busy" } });
	expect([0, 1, 2].map((count) => shouldRetry(count, error))).toEqual([true, true, false]);
});
