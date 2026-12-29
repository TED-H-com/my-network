import { type RefObject, useEffect, useLayoutEffect, useRef } from "react";
import { hasOpenDialog } from "./focus.ts";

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

function restoreFocus(opener: HTMLElement) {
	if (!opener.isConnected || document.activeElement !== document.body) return;
	if (!opener.hasAttribute("disabled")) {
		opener.focus();
		return;
	}
	// A save can finish closing the dialog before React enables the opener.
	const observer = new MutationObserver(() => {
		observer.disconnect();
		if (opener.isConnected && document.activeElement === document.body && !hasOpenDialog())
			opener.focus();
	});
	observer.observe(opener, { attributeFilter: ["disabled"] });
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
		if (!open || dismissible) return;
		const active = document.activeElement;
		if (active === document.body || active?.matches(":disabled")) panelRef.current?.focus();
	}, [open, dismissible, panelRef]);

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
				if (dismissibleRef.current) {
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
			if (previousFocused) restoreFocus(previousFocused);
		};
	}, [open, panelRef, onCloseRef]);
}
