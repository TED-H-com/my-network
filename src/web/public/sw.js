const CACHE_NAME = "my-network-shell-v3";
const APP_SHELL_FILES = [
	"/",
	"/index.html",
	"/appearance.js",
	"/manifest.webmanifest",
	"/icon.svg",
	"/icon-192.png",
	"/icon-512.png",
	"/icon-maskable-512.png",
	"/apple-touch-icon.png",
];

self.addEventListener("install", (event) => {
	event.waitUntil(caches.open(CACHE_NAME).then((cache) => cache.addAll(APP_SHELL_FILES)));
});

self.addEventListener("activate", (event) => {
	event.waitUntil(
		caches
			.keys()
			.then((keys) =>
				Promise.all(
					keys.filter((key) => key !== CACHE_NAME).map((staleKey) => caches.delete(staleKey)),
				),
			)
			.then(() => self.clients.claim()),
	);
});

self.addEventListener("message", (event) => {
	const payload = event.data;
	if (typeof payload === "object" && payload !== null && payload.type === "SKIP_WAITING") {
		self.skipWaiting();
	}
});

async function networkFirstNavigation(request) {
	const cache = await caches.open(CACHE_NAME);
	try {
		const response = await fetch(request);
		if (response.ok) {
			await cache.put("/", response.clone());
		}
		return response;
	} catch {
		const cachedRoot = await cache.match("/");
		if (cachedRoot !== undefined) return cachedRoot;
		const cachedIndex = await cache.match("/index.html");
		if (cachedIndex !== undefined) return cachedIndex;
		return new Response("Offline", {
			status: 503,
			headers: { "Content-Type": "text/plain; charset=utf-8" },
		});
	}
}

async function cacheFirstAsset(request) {
	const cache = await caches.open(CACHE_NAME);
	const cached = await cache.match(request);
	if (cached !== undefined) return cached;

	const response = await fetch(request);
	if (response.ok) {
		await cache.put(request, response.clone());
	}
	return response;
}

async function networkFirstStatic(request) {
	const cache = await caches.open(CACHE_NAME);
	try {
		const response = await fetch(request);
		if (response.ok) {
			await cache.put(request, response.clone());
		}
		return response;
	} catch {
		const cached = await cache.match(request);
		if (cached !== undefined) return cached;
		throw new Error("Offline and uncached");
	}
}

self.addEventListener("fetch", (event) => {
	const { request } = event;
	if (request.method !== "GET") return;

	const url = new URL(request.url);
	if (url.origin !== self.location.origin) return;

	// Never cache or intercept API endpoints.
	if (url.pathname === "/api" || url.pathname.startsWith("/api/")) return;

	// A LIFF navigation must never replace or fall back to the cached app shell.
	if (
		url.pathname.startsWith("/line/") ||
		/\/line(?:\/(?:capture|cards|people))?$/.test(url.pathname)
	)
		return;

	if (request.mode === "navigate") {
		event.respondWith(networkFirstNavigation(request));
		return;
	}

	if (url.pathname.startsWith("/assets/")) {
		event.respondWith(cacheFirstAsset(request));
		return;
	}

	if (APP_SHELL_FILES.includes(url.pathname)) {
		event.respondWith(networkFirstStatic(request));
	}
});
