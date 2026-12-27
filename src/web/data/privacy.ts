export const RECENT_SEARCHES = "my-network.recent-searches";

async function clearEntry(cache: Cache, request: Request) {
	const path = new URL(request.url).pathname;
	if (
		/^\/api(?:\/|$)/.test(path) ||
		request.destination === "image" ||
		/\.(?:png|jpe?g|webp|svg|gif|ico|avif)$/i.test(path) ||
		(await cache.match(request, { ignoreVary: true }))?.headers
			.get("content-type")
			?.toLowerCase()
			.startsWith("image/")
	) {
		await cache.delete(request, { ignoreVary: true });
	}
}

/**
 * Queries and mutations live only in memory. Recent searches are the only personal web storage
 * entry. Leave the language preference and IndexedDB alone: it holds the original unsent photos.
 * Keep the offline shell and scripts, but remove API responses and images even from older caches.
 */
export async function clearBrowserData(): Promise<void> {
	try {
		localStorage.removeItem(RECENT_SEARCHES);
	} catch {
		// Storage may be disabled independently of CacheStorage.
	}
	try {
		if (typeof caches === "undefined") return;
		await Promise.all(
			(await caches.keys()).map(async (name) => {
				const cache = await caches.open(name);
				await Promise.all((await cache.keys()).map((request) => clearEntry(cache, request)));
			}),
		);
	} catch {
		// A browser may expose CacheStorage but deny access to it.
	}
}
