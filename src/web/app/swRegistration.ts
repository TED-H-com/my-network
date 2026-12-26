type SwUpdateListener = (applyUpdate: () => void) => void;

let pendingApplyUpdate: (() => void) | null = null;
const listeners = new Set<SwUpdateListener>();

function emitUpdateAvailable(applyUpdate: () => void): void {
	pendingApplyUpdate = applyUpdate;
	for (const listener of listeners) {
		listener(applyUpdate);
	}
}

export function subscribeSwUpdate(listener: SwUpdateListener): () => void {
	listeners.add(listener);
	if (pendingApplyUpdate !== null) {
		listener(pendingApplyUpdate);
	}
	return () => {
		listeners.delete(listener);
	};
}

function attachWaitingWorker(worker: ServiceWorker): void {
	let reloading = false;
	const applyUpdate = () => {
		if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return;
		navigator.serviceWorker.addEventListener("controllerchange", () => {
			if (reloading) return;
			reloading = true;
			window.location.reload();
		});
		worker.postMessage({ type: "SKIP_WAITING" });
	};
	emitUpdateAvailable(applyUpdate);
}

/**
 * Registers `/sw.js` in production builds and notifies subscribed UI toast bridges whenever an
 * updated service worker finishes installing and is waiting to take control.
 */
export function registerProductionServiceWorker(): void {
	if (!import.meta.env.PROD) return;
	if (typeof window === "undefined" || !("serviceWorker" in navigator)) return;

	const register = async () => {
		try {
			const registration = await navigator.serviceWorker.register("/sw.js", { scope: "/" });
			if (registration.waiting !== null && navigator.serviceWorker.controller !== null) {
				attachWaitingWorker(registration.waiting);
			}

			registration.addEventListener("updatefound", () => {
				const installing = registration.installing;
				if (installing === null) return;
				installing.addEventListener("statechange", () => {
					if (installing.state === "installed" && navigator.serviceWorker.controller !== null) {
						attachWaitingWorker(installing);
					}
				});
			});
		} catch {
			// Offline or restricted context where SW registration is disallowed; app still runs normally.
		}
	};

	if (document.readyState === "complete") {
		void register();
	} else {
		window.addEventListener(
			"load",
			() => {
				void register();
			},
			{ once: true },
		);
	}
}
