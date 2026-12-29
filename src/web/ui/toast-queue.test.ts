import { describe, expect, it } from "vitest";
import { displayedToasts, queueToast, type ToastVariant, toastDuration } from "./Toast.tsx";

const notice = (id: string, variant: ToastVariant = "info", durationMs = 4500, seen = true) => ({
	seen,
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

	it("skips focused and unseen rows when choosing the oldest timed notice to remove", () => {
		const previous = [
			notice("focused"),
			notice("clipped", "success", 4500, false),
			notice("oldest"),
			notice("d"),
			notice("e"),
		];
		const updated = queueToast(previous, notice("f"), "focused");
		expect(updated.map((item) => item.id)).toEqual(["focused", "clipped", "d", "e", "f"]);
		expect(queueToast(updated, notice("g")).map((item) => item.id)).toEqual([
			"clipped",
			"d",
			"e",
			"f",
			"g",
		]);
	});

	it("shows persistent notices immediately and admits waiting timed notices in arrival order", () => {
		const waiting = ["a", "b", "c", "d", "e", "f", "g"].map((id) =>
			notice(id, "success", 4500, false),
		);
		const queue = waiting.reduce<typeof waiting>((prev, item) => queueToast(prev, item), []);
		const deletion = notice("deleted", "info", 0);
		const updated = queueToast(queue, deletion);
		expect(updated).toEqual([...waiting, deletion]);
		expect(displayedToasts(updated)).toEqual([...waiting.slice(0, 5), deletion]);
		expect(displayedToasts(updated.slice(1))).toEqual([...waiting.slice(1, 6), deletion]);
		expect(displayedToasts(updated.slice(2))).toEqual([...waiting.slice(2), deletion]);
	});

	it("keeps at most ten unseen timed notices and never drops the focused one for a later arrival", () => {
		const ids = ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"];
		const unseen = (id: string) => notice(id, "success", 4500, false);
		const full = ids.reduce<ReturnType<typeof unseen>[]>(
			(prev, id) => queueToast(prev, unseen(id), "a"),
			[],
		);
		expect(full.map((item) => item.id)).toEqual(ids);
		// The focused first row stays. The oldest of the others makes room.
		const next = queueToast(full, unseen("k"), "a");
		expect(next.map((item) => item.id)).toEqual(["a", "c", "d", "e", "f", "g", "h", "i", "j", "k"]);
		expect(queueToast(full, unseen("k")).map((item) => item.id)).toEqual([...ids.slice(1), "k"]);
		// A persistent notice takes no timed place, so nothing unseen is dropped for it.
		const deletion = notice("deleted", "info", 0);
		expect(queueToast(full, deletion)).toEqual([...full, deletion]);
		// Nine waiting rows are not yet a full queue.
		expect(queueToast(full.slice(1), unseen("k")).map((item) => item.id)).toEqual([
			...ids.slice(1),
			"k",
		]);
		expect(queueToast(full.slice(2), unseen("k"))).toHaveLength(9);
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
