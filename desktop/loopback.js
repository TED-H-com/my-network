// In the packaged app the server is always on this machine. Chromium's
// navigator.onLine describes the network adapter, so letting it pause queries
// or the upload queue would disable local cards in airplane mode. A real
// backend failure is still reported by fetch and the service lifecycle.
if (location.hostname === "127.0.0.1" && navigator.userAgent.includes("Electron/")) {
	Object.defineProperty(navigator, "onLine", { value: true, configurable: true });
	window.addEventListener("offline", (event) => event.stopImmediatePropagation(), true);
}
