// Runs before the stylesheet. Settings reads these attributes even when storage is blocked.
(() => {
	let stored;
	try {
		stored = JSON.parse(localStorage.getItem("my-network.appearance"));
	} catch {
		// Invalid JSON and unavailable storage both use the defaults.
	}
	const { theme, textSize } = stored ?? {};
	const root = document.documentElement;
	root.dataset.theme = theme === "dark" || theme === "system" ? theme : "light";
	root.dataset.textSize =
		textSize === "large" || textSize === "extra-large" ? textSize : "standard";
})();
