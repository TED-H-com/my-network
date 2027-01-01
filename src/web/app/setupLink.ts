import { useLayoutEffect, useState } from "react";

// Keep the one-time code out of router state and persistent browser storage.
// Only the setup form can use it, and only until it submits or is closed.
let initialCode: string | null = null;

function readSetupFragment() {
	if (location.pathname !== "/setup" || !location.hash.startsWith("#code=")) return null;
	const code = location.hash.slice(6);
	history.replaceState(history.state, "", location.pathname + location.search);
	return /^[0-9A-HJKMNP-TV-Z]{4}(?:-[0-9A-HJKMNP-TV-Z]{4}){2}$/.test(code) ? code : null;
}

export function captureSetupLink() {
	initialCode = readSetupFragment();
}

export function useSetupLink() {
	// Strict Mode may render twice before committing. Clear the handoff only on commit.
	const [link, setLink] = useState(initialCode);
	useLayoutEffect(() => {
		initialCode = null;
		// The browser may stay on /setup when another link opens in this tab.
		function update() {
			const code = readSetupFragment();
			if (code) setLink(code);
		}
		update();
		window.addEventListener("hashchange", update);
		return () => window.removeEventListener("hashchange", update);
	}, []);
	return [link, setLink] as const;
}
