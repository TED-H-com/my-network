import { useLayoutEffect, useRef } from "react";

interface ActiveDialog {
	readonly panel: HTMLDialogElement;
	readonly escape: (event: KeyboardEvent) => void;
}

const dialogs: ActiveDialog[] = [];
const listeners = new Set<() => void>();

/** Notify the listener after each active dialog opens or closes, including nested dialogs. */
export function subscribeDialogs(listener: () => void): () => void {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

// Activity retains the DOM while hidden, but disconnects the overlay's layout effect.
export function registerDialog(dialog: ActiveDialog) {
	dialogs.push(dialog);
	for (const listener of listeners) listener();
	return () => {
		const index = dialogs.indexOf(dialog);
		if (index < 0) return;
		dialogs.splice(index, 1);
		for (const listener of listeners) listener();
	};
}

export function topDialog() {
	return dialogs.at(-1);
}

export function hasOpenDialog() {
	return dialogs.length > 0;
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
