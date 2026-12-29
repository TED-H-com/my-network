import { useLayoutEffect, useRef } from "react";

/** The phone and desktop headers share a title, but only one is visible. */
export function pageHeading() {
	if (document.querySelector("dialog[open]")) return null;
	return Array.from(document.querySelectorAll("h1")).find((h) => h.getClientRects().length);
}

/** Resolve the target after React has attached the new refs. Leave initial focus alone. */
export function useFocusOnChange<T>(value: T, target: () => HTMLElement | null | undefined) {
	const last = useRef(value);
	useLayoutEffect(() => {
		const previous = last.current;
		last.current = value;
		if (previous !== value) target()?.focus();
	}, [value, target]);
}
