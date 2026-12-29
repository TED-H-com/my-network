import { useLayoutEffect, useRef } from "react";

export function hasOpenDialog() {
	return document.querySelector("dialog[open]") !== null;
}

/** The phone and desktop headers share a title, but only one is visible. */
export function pageHeading() {
	if (hasOpenDialog()) return null;
	return Array.from(document.querySelectorAll("h1")).find((h) => h.getClientRects().length);
}

/** Resolve the target after React has attached the new refs. Leave initial focus alone. */
export function useFocusOnChange<T>(value: T, target: () => HTMLElement | null | undefined) {
	const last = useRef(value);
	useLayoutEffect(() => {
		const previous = last.current;
		last.current = value;
		if (previous === value) return;
		// Resolve even during a modal so callers can clear their pending handoff.
		const next = target();
		if (next && !hasOpenDialog()) next.focus();
	}, [value, target]);
}
