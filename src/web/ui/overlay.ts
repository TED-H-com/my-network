import { type RefObject, useLayoutEffect, useRef } from "react";
import { hasOpenDialog, registerDialog, subscribeDialogs, topDialog } from "./focus.ts";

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

function getFocusableElements(container: HTMLElement): HTMLElement[] {
	const nodes = Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
	// A responsive layout can hide the first or last Tab stop without disabling it.
	return nodes.filter(
		(node) => node.tabIndex >= 0 && !node.matches(":disabled") && isVisible(node),
	);
}

function trapFocusOnTab(event: KeyboardEvent, container: HTMLElement): void {
	const focusable = getFocusableElements(container);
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

function restoreFocus(opener: HTMLElement) {
	if (document.activeElement !== document.body || !isVisible(opener)) return;
	const parent = topDialog();
	if (parent && !parent.panel.contains(opener)) return;
	if (!opener.matches(":disabled")) {
		opener.focus();
		return;
	}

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
	// Watch the path to the opener for removal, even if it is reinserted in the same turn.
	for (let ancestor = opener.parentElement; ancestor; ancestor = ancestor.parentElement) {
		observer.observe(ancestor, { childList: true });
	}
}

/** Keep the same opener and scroll lock for the whole time a Dialog or Sheet is open. */
export function useModalOverlay(
	open: boolean,
	dismissible: boolean,
	panelRef: RefObject<HTMLDialogElement | null>,
	onCloseRef: RefObject<() => void>,
) {
	const dismissibleRef = useRef(dismissible);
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
		const opener = document.activeElement;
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
			(getFocusableElements(panel)[0] ?? panel).focus();
		});

		return () => {
			cancelAnimationFrame(frame);
			// A covered dialog must not reclaim focus if both panels unmount before the microtask.
			const wasTop = topDialog()?.panel === panel;
			unregister();
			// Wait for React to remove the old panel and focus any new destination.
			if (wasTop && opener instanceof HTMLElement) queueMicrotask(() => restoreFocus(opener));
		};
	}, [open, panelRef, onCloseRef]);
}
