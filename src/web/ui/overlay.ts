import { type RefObject, useEffect } from "react";

const FOCUSABLE_SELECTOR = [
	"a[href]",
	"button:not([disabled])",
	"input:not([disabled]):not([type='hidden'])",
	"select:not([disabled])",
	"textarea:not([disabled])",
	"[tabindex]:not([tabindex='-1'])",
].join(",");

let activeLocks = 0;
let savedOverflow = "";

/**
 * Reference-counted scroll lock on `document.body` so stacked overlays (e.g. a confirm dialog
 * opened on top of a sheet) release body scrolling only after the last overlay closes.
 */
function acquireScrollLock(): () => void {
	if (typeof document === "undefined") return () => {};
	if (activeLocks === 0) {
		savedOverflow = document.body.style.overflow;
		document.body.style.overflow = "hidden";
	}
	activeLocks += 1;
	let released = false;
	return () => {
		if (released) return;
		released = true;
		activeLocks = Math.max(0, activeLocks - 1);
		if (activeLocks === 0) {
			document.body.style.overflow = savedOverflow;
		}
	};
}

function getFocusableElements(container: HTMLElement): HTMLElement[] {
	const nodes = Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
	return nodes.filter((node) => !node.hasAttribute("disabled") && node.tabIndex >= 0);
}

function trapFocusOnTab(event: KeyboardEvent, container: HTMLElement): void {
	if (event.key !== "Tab") return;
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
	if (event.shiftKey) {
		if (active === first || !container.contains(active)) {
			event.preventDefault();
			last.focus();
		}
	} else if (active === last || !container.contains(active)) {
		event.preventDefault();
		first.focus();
	}
}

/**
 * The modal behaviour of Dialog and Sheet: scroll lock, first focus, Escape when dismissible,
 * Tab kept inside the panel, and focus given back on close. The refs keep their identity, so
 * a new close callback on each render does not restart it.
 */
export function useModalOverlay(
	open: boolean,
	dismissible: boolean,
	panelRef: RefObject<HTMLDialogElement | null>,
	onCloseRef: RefObject<() => void>,
) {
	useEffect(() => {
		if (!open || typeof document === "undefined") return;
		const previousFocused =
			document.activeElement instanceof HTMLElement ? document.activeElement : null;
		const releaseScroll = acquireScrollLock();

		const frame = requestAnimationFrame(() => {
			const panel = panelRef.current;
			if (panel === null) return;
			const focusable = getFocusableElements(panel);
			const initialTarget = focusable[0] ?? panel;
			initialTarget.focus();
		});

		const handleKeyDown = (event: KeyboardEvent) => {
			const panel = panelRef.current;
			if (event.key === "Escape") {
				if (dismissible) {
					event.preventDefault();
					event.stopPropagation();
					onCloseRef.current();
				}
				return;
			}
			if (panel !== null) {
				trapFocusOnTab(event, panel);
			}
		};

		document.addEventListener("keydown", handleKeyDown);
		return () => {
			cancelAnimationFrame(frame);
			document.removeEventListener("keydown", handleKeyDown);
			releaseScroll();
			if (previousFocused?.isConnected && document.activeElement === document.body)
				previousFocused.focus();
		};
	}, [open, dismissible, panelRef, onCloseRef]);
}
