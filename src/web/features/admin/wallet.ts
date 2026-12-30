import type { WalletDecision, WalletPreview, WalletStatus } from "../../../shared/wallet.ts";

export type Options = Pick<WalletPreview, "categories" | "useCreationDate" | "longNotes"> & {
	allCategories?: boolean;
};
export const defaults: Options = { categories: [], useCreationDate: false, longNotes: null };
export function walletQuery({ categories, useCreationDate, longNotes, allCategories }: Options) {
	const params = new URLSearchParams();
	if (useCreationDate) params.set("useCreationDate", "1");
	if (longNotes) params.set("longNotes", longNotes);
	if (categories.length ? categories.every((c) => c.selected) : allCategories)
		params.set("allCategories", "1");
	else for (const { selected, name } of categories) if (selected) params.append("category", name);
	// URLSearchParams percent-encodes non-ASCII bytes, so each character costs one byte.
	const query = params.toString();
	return { query, tooLong: query.length > 4096 };
}
export function step(state: WalletStatus["state"] | undefined) {
	if (state === "running" || state === "cancelling") return "progress";
	if (state === "done" || state === "cancelled") return "results";
	return "review";
}
export function decide(position: number, value: string): WalletDecision | undefined {
	if (!value) return;
	if (value === "skip" || value === "draft" || value === "new") return { position, action: value };
	return { position, action: "merge", personId: value };
}

// One FIFO per tab. Each mounted picture can have just one place (at most 5,000 rows).
const waiting = new Set<() => void>();
let active = 0;
function pump() {
	for (const start of waiting) {
		if (active >= 4) break;
		waiting.delete(start);
		active++;
		start();
	}
}
export function schedulePicture(read: (signal: AbortSignal) => Promise<void>) {
	const controller = new AbortController();
	const start = () =>
		void read(controller.signal).finally(() => {
			active--;
			pump();
		});
	waiting.add(start);
	pump();
	return () => {
		waiting.delete(start);
		controller.abort();
	};
}
