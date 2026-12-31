// Install before navigation to run the first frame between a driver's focus and its key.
// This makes a misplaced key reproducible even when the two normally beat the frame.
import type { BrowserContext, Page } from "@playwright/test";

export function frameLimit(value: string | undefined): number | undefined {
	if (value === undefined || value === "") return undefined;
	const ms = Number(value);
	// Browser timers take a signed 32-bit delay. Larger values would fire immediately.
	if (!/^\d+$/.test(value) || ms < 1 || ms > 2_147_483_647) {
		throw new Error("MYNETWORK_E2E_HOLD_FRAMES must be a positive integer in ms (1–2147483647)");
	}
	return ms;
}

export async function holdFrames(target: Page | BrowserContext, limit?: number) {
	await target.addInitScript((limit) => {
		let nextId = 0;
		const held = new Map<number, { callback: FrameRequestCallback; timer: number | undefined }>();

		function run(id: number) {
			const frame = held.get(id);
			if (!frame) return;
			window.cancelAnimationFrame(id);
			frame.callback(performance.now());
		}

		function releaseOnFocus() {
			const ids = [...held.keys()];
			queueMicrotask(() => ids.forEach(run));
		}

		window.requestAnimationFrame = (callback) => {
			// A same-origin popup can keep this window but replace its initial document.
			// Register on the requesting document, which deduplicates the same listener.
			document.addEventListener("focusin", releaseOnFocus, true);
			const id = ++nextId;
			const timer = limit === undefined ? undefined : window.setTimeout(() => run(id), limit);
			held.set(id, { callback, timer });
			return id;
		};
		window.cancelAnimationFrame = (id) => {
			window.clearTimeout(held.get(id)?.timer);
			held.delete(id);
		};
	}, limit);
}
