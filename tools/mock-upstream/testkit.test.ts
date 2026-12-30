import { expect, it, vi } from "vitest";
import { waitFor } from "./testkit.ts";

it("allows a condition the full 15 seconds by default and honors a shorter deadline", async () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	try {
		for (const timeout of [undefined, 10]) {
			const deadline = Date.now() + (timeout ?? 15_000);
			let polls = 0;
			const waiting = waitFor(() => {
				// Poll at the deadline, then one millisecond past it.
				vi.setSystemTime(deadline + polls++);
				return false;
			}, timeout);
			await expect(waiting).rejects.toThrow("The awaited condition did not come true in time.");
			expect(polls).toBe(2);
		}
	} finally {
		vi.useRealTimers();
	}
});
