import { type RefObject, useLayoutEffect, useRef } from "react";
import {
	hasOpenDialog,
	pageHeading,
	registerDialog,
	subscribeDialogs,
	topDialog,
} from "./focus.ts";

const FOCUSABLE_SELECTOR = [
	"a[href]",
	"button:not([disabled])",
	"input:not([disabled]):not([type='hidden'])",
	"select:not([disabled])",
	"textarea:not([disabled])",
	"[tabindex]:not([tabindex='-1'])",
].join(",");

function handleKeyDown(event: KeyboardEvent) {
	const dialog = topDialog();
	if (!dialog) return;
	if (event.key === "Escape") dialog.escape(event);
	if (event.key === "Tab") trapFocusOnTab(event, dialog.panel);
}

// One keyboard listener and one scroll lock from the first open to the last close.
let savedOverflow: string | undefined;
subscribeDialogs(() => {
	const open = hasOpenDialog();
	if (open && savedOverflow === undefined) {
		savedOverflow = document.body.style.overflow;
		document.body.style.overflow = "hidden";
		document.addEventListener("keydown", handleKeyDown);
	} else if (!open && savedOverflow !== undefined) {
		document.removeEventListener("keydown", handleKeyDown);
		document.body.style.overflow = savedOverflow;
		savedOverflow = undefined;
	}
});

function isNamedRadio(node: HTMLElement): node is HTMLInputElement {
	return node instanceof HTMLInputElement && node.type === "radio" && node.name !== "";
}

function getFocusableElements(container: HTMLElement, backwards = false): HTMLElement[] {
	const nodes = Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
	// A responsive layout can hide the first or last Tab stop without disabling it.
	const eligible = nodes.filter(
		(node) => node.tabIndex >= 0 && !node.matches(":disabled") && isVisible(node),
	);
	// Positive tab indices precede zero, with ties in document order.
	const order = (node: HTMLElement) => node.tabIndex || Number.MAX_SAFE_INTEGER;
	eligible.sort((a, b) => order(a) - order(b));

	// All descendants share a tree. Within it, the form owner and name identify a group.
	const radios = eligible.filter(isNamedRadio);
	const groups = new Map<HTMLFormElement | null, Map<string, HTMLInputElement>>();
	if (backwards) radios.reverse();
	// A group is one stop: the member that has focus, else the checked one, else the first one
	// in the direction of travel.
	const rank = (radio: HTMLInputElement) =>
		radio === document.activeElement ? 2 : radio.checked ? 1 : 0;
	for (const radio of radios) {
		let byName = groups.get(radio.form);
		if (!byName) {
			byName = new Map();
			groups.set(radio.form, byName);
		}
		const stop = byName.get(radio.name);
		if (!stop || rank(radio) > rank(stop)) byName.set(radio.name, radio);
	}
	return eligible.filter(
		(node) => !isNamedRadio(node) || groups.get(node.form)?.get(node.name) === node,
	);
}

function trapFocusOnTab(event: KeyboardEvent, container: HTMLElement): void {
	const focusable = getFocusableElements(container, event.shiftKey);
	if (focusable.length === 0) {
		event.preventDefault();
		container.focus();
		return;
	}
	const first = focusable[0];
	const last = focusable.at(-1);
	if (first === undefined || last === undefined) return;

	const active = document.activeElement;
	// The panel itself can retain focus when a failed save re-enables its controls.
	if (
		active === container ||
		!container.contains(active) ||
		active === (event.shiftKey ? first : last)
	) {
		event.preventDefault();
		(event.shiftKey ? last : first).focus();
	}
}

function isVisible(node: HTMLElement) {
	return (
		node.isConnected &&
		node.getClientRects().length > 0 &&
		getComputedStyle(node).visibility === "visible"
	);
}

// A dialog that takes the place of a closing one, for example a confirmation
// that replaces a tag picker or the More sheet, returns focus to its opener.
const inheritedOpeners = new WeakMap<HTMLElement, HTMLElement>();

function focusPanel(panel: HTMLElement) {
	(getFocusableElements(panel)[0] ?? panel).focus();
}

function restoreFocus(opener: HTMLElement | undefined, covered: HTMLDialogElement | undefined) {
	if (document.activeElement !== document.body) return;
	const panel = topDialog()?.panel;
	if (opener && isVisible(opener)) {
		if (panel && !panel.contains(opener)) {
			// Only a replacement inherits. A panel we just uncovered keeps its own opener.
			if (panel !== covered) inheritedOpeners.set(panel, opener);
		} else if (opener.matches(":disabled")) {
			waitForOpener(opener);
			return;
		} else {
			opener.focus();
		}
	}
	// A visible opener can still reject focus (for example in an inert subtree).
	if (document.activeElement !== document.body) return;
	if (panel) focusPanel(panel);
	else pageHeading()?.focus();
}

function waitForOpener(opener: HTMLElement) {
	// React can enable the opener after the dialog closes. Once focus or the screen
	// changes, returning to body must never revive that earlier request.
	const controller = new AbortController();
	const { signal } = controller;
	const unsubscribe = subscribeDialogs(cancel);
	function cancel() {
		controller.abort();
		unsubscribe();
		observer.disconnect();
	}
	const observer = new MutationObserver((records) => {
		if (
			!opener.isConnected ||
			records.some((record) =>
				Array.from(record.removedNodes).some((node) => node.contains(opener)),
			)
		) {
			cancel();
		} else if (!opener.matches(":disabled")) {
			cancel();
			if (document.activeElement === document.body && isVisible(opener)) opener.focus();
		}
	});
	document.addEventListener("focusin", cancel, { capture: true, signal });
	for (const event of ["popstate", "pushState", "replaceState", "pagehide"]) {
		window.addEventListener(event, cancel, { signal });
	}
	observer.observe(opener, { attributeFilter: ["disabled"] });
	// Watch the path to the opener for removal, even if it is reinserted in the same turn,
	// and for a fieldset that disables it.
	for (let ancestor = opener.parentElement; ancestor; ancestor = ancestor.parentElement) {
		observer.observe(ancestor, { childList: true, attributeFilter: ["disabled"] });
	}
}

function usableOpener(active: Element | null, panel: HTMLElement) {
	if (!(active instanceof HTMLElement) || active === document.body) return null;
	return isVisible(active) && !panel.contains(active) ? active : null;
}

function returnTarget(opener: HTMLElement | null, panel: HTMLElement) {
	const inherited = inheritedOpeners.get(panel);
	inheritedOpeners.delete(panel);
	return opener ?? inherited;
}

/** Keep the same opener and scroll lock for the whole time a Dialog or Sheet is open. */
export function useModalOverlay(
	open: boolean,
	dismissible: boolean,
	panelRef: RefObject<HTMLDialogElement | null>,
	onCloseRef: RefObject<() => void>,
) {
	const dismissibleRef = useRef(dismissible);
	// Activity and StrictMode reconnect an open dialog. It keeps its first opener.
	const openerRef = useRef<HTMLElement | null>(null);
	useLayoutEffect(() => {
		if (!open) openerRef.current = null;
	}, [open]);
	useLayoutEffect(() => {
		dismissibleRef.current = dismissible;
		// Saving can disable every control, including the one that had focus.
		if (!open || dismissible || topDialog()?.panel !== panelRef.current) return;
		const active = document.activeElement;
		if (active === document.body || active?.matches(":disabled")) panelRef.current?.focus();
	}, [open, dismissible, panelRef]);

	useLayoutEffect(() => {
		const panel = panelRef.current;
		if (!open || !panel) return;
		openerRef.current ??= usableOpener(document.activeElement, panel);
		const opener = openerRef.current;
		const unregister = registerDialog({
			panel,
			escape(event) {
				if (!dismissibleRef.current) return;
				event.preventDefault();
				event.stopPropagation();
				onCloseRef.current();
			},
		});

		const frame = requestAnimationFrame(() => {
			if (topDialog()?.panel !== panel) return;
			// A control that took focus before the first frame keeps it.
			if (getFocusableElements(panel).some((node) => node === document.activeElement)) return;
			focusPanel(panel);
		});

		return () => {
			cancelAnimationFrame(frame);
			// A covered dialog must not reclaim focus if both panels unmount before the microtask.
			const wasTop = topDialog()?.panel === panel;
			unregister();
			// Wait for React to remove the old panel and focus any new destination.
			if (!wasTop) return;
			const covered = topDialog()?.panel;
			queueMicrotask(() => restoreFocus(returnTarget(opener, panel), covered));
		};
	}, [open, panelRef, onCloseRef]);
}
