// Install before navigation to run the first frame between a driver's focus and its key.
// This makes a misplaced key reproducible even when the two normally beat the frame.
import type { Page } from "@playwright/test";

export async function holdFrames(page: Page, limit?: number) {
	await page.addInitScript((limit) => {
		let nextId = 0;
		const held = new Map<number, { callback: FrameRequestCallback; timer: number | undefined }>();

		function run(id: number) {
			const frame = held.get(id);
			if (!frame) return;
			window.cancelAnimationFrame(id);
			frame.callback(performance.now());
		}

		window.requestAnimationFrame = (callback) => {
			const id = ++nextId;
			const timer = limit === undefined ? undefined : window.setTimeout(() => run(id), limit);
			held.set(id, { callback, timer });
			return id;
		};
		window.cancelAnimationFrame = (id) => {
			window.clearTimeout(held.get(id)?.timer);
			held.delete(id);
		};
		document.addEventListener(
			"focusin",
			() => {
				const ids = [...held.keys()];
				queueMicrotask(() => ids.forEach(run));
			},
			true,
		);
	}, limit);
}
