// The build supplies a version and finite list of public files. Never cache user data,
// arbitrary query strings, or responses from other projects on this origin.
const prefix = "my-network-web-v1-";
const cacheKey = prefix + BUILD_ID;
const root = new URL("./", self.location.href);
const resources = new Set(PUBLIC_FILES.map((path) => new URL(path, root).href));
self.addEventListener("install", (event) => {
	event.waitUntil(
		caches
			.open(cacheKey)
			.then((cache) =>
				cache.addAll([...resources].map((url) => new Request(url, { cache: "reload" }))),
			),
	);
});
self.addEventListener("activate", (event) => {
	event.waitUntil(
		(async () => {
			const keys = await caches.keys();
			await Promise.all(
				keys
					.filter((key) => key.startsWith(prefix) && key !== cacheKey)
					.map((key) => caches.delete(key)),
			);
			await self.clients.claim();
		})(),
	);
});
self.addEventListener("fetch", (event) => {
	const { request } = event;
	if (request.method !== "GET") return;
	const url = new URL(request.url);
	if (url.origin !== root.origin) return;
	if (
		request.mode === "navigate" &&
		[root.pathname, `${root.pathname}index.html`].includes(url.pathname)
	) {
		event.respondWith(
			fetch(request).catch(async () =>
				(await caches.open(cacheKey))
					.match(root.href)
					.then((response) => response ?? Response.error()),
			),
		);
	} else if (resources.has(url.href)) {
		event.respondWith(
			caches
				.open(cacheKey)
				.then((cache) => cache.match(request))
				.then((response) => response ?? fetch(request)),
		);
	}
});
