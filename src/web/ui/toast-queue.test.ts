import { describe, expect, it } from "vitest";
import { queueToast, type ToastVariant, toastDuration } from "./Toast.tsx";

const notice = (id: string, variant: ToastVariant = "info", durationMs = 4500) => ({
	id,
	variant,
	durationMs,
});

function show(list: ReturnType<typeof notice>[], ...ids: string[]) {
	for (const id of ids) list = queueToast(list, notice(id));
	return list.map((item) => item.id);
}

describe("notice timing and queue", () => {
	it("keeps an error that offers an action until it is closed, and leaves other notices timed", () => {
		const action = { label: "Retry", onClick: () => {} };
		expect(toastDuration({ message: "", variant: "error", action })).toBe(0);
		expect(toastDuration({ message: "", variant: "error", action, durationMs: 9000 })).toBe(0);
		expect(toastDuration({ message: "", variant: "error" })).toBe(4500);
		expect(toastDuration({ message: "", variant: "info", action })).toBe(4500);
		expect(toastDuration({ message: "", variant: "success", action, durationMs: 8000 })).toBe(8000);
		expect(toastDuration({ message: "", variant: "error", durationMs: 0 })).toBe(0);
	});

	it("never evicts a notice that stays until it is closed, while timed notices make room", () => {
		const kept = [notice("recovery", "error", 0), notice("update", "info", 0)];
		expect(show(kept, "a", "b", "c", "d", "e", "f")).toEqual([
			"recovery",
			"update",
			"b",
			"c",
			"d",
			"e",
			"f",
		]);
	});

	it("counts repeated deletions in place without combining different recovery destinations", () => {
		const deletion = { ...notice("deleted", "info", 0), key: 1, count: 1 };
		const recovery = (id: string, key: number) => ({
			...notice(id, "error", 0),
			key,
			message: "Undo that role merge first",
			href: `/people/${id}`,
		});
		const first = recovery("a", 2);
		const second = recovery("b", 3);
		const queue = [deletion, first, second];
		const updated = queueToast(queue, { ...deletion, key: 4 });
		expect(updated).toEqual([{ ...deletion, count: 2 }, first, second]);
		expect(deletion.count).toBe(1);
		expect(queueToast(updated, { ...deletion, key: 5 })[0]).toEqual({ ...deletion, count: 3 });
	});

	it("evicts a timed error like any other notice and moves a repeated notice to the end", () => {
		expect(show([notice("failed", "error")], "a", "b", "c", "d", "e")).toEqual([
			"a",
			"b",
			"c",
			"d",
			"e",
		]);
		expect(show([notice("recovery", "error", 0)], "a", "recovery")).toEqual(["a", "recovery"]);
	});
});
