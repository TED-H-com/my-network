import { type ReactNode, useLayoutEffect, useRef } from "react";
import { topDialog } from "./focus.ts";

/** Only replace lost focus. A dialog or a choice made during the request takes precedence. */
function recoverFocus(target: HTMLElement | null) {
	// A focused control that is disabled or removed hands focus to the body (the browser's focus fixup), and
	// document.activeElement never returns a removed element, so the body is the only sign of lost focus.
	const active = document.activeElement;
	if (active && active !== document.body) return;
	const panel = topDialog()?.panel;
	if (target && (!panel || panel.contains(target))) target.focus();
}

export type ActionError = Error | null | (Error | null)[];

/** Pick the latest failed submission for the text, but keep every action error for focus.
 * A retry can expose an older failure again without making it a new focus target. */
export function sharedFailure(
	actions: readonly { error: Error | null; submittedAt: number }[],
	passive: Error | null = null,
) {
	let latest: (typeof actions)[number] | undefined;
	for (const action of actions) {
		if (action.error && (!latest || action.submittedAt > latest.submittedAt)) latest = action;
	}
	return { error: latest?.error ?? passive, actionError: actions.map((action) => action.error) };
}

/** Key the handoff to the failed action, never to translations or background refreshes. */
export function Alert({
	as: Tag = "div",
	actionError,
	children,
	className,
	id,
}: {
	as?: "div" | "p";
	actionError?: ActionError | undefined;
	children: ReactNode;
	className?: string;
	id?: string | undefined;
}) {
	const ref = useRef<HTMLDivElement | HTMLParagraphElement>(null);
	// Several controls can share one message. Another failure can leave its text unchanged.
	const previous = useRef<(Error | null)[]>([]);
	useLayoutEffect(() => {
		const errors = Array.isArray(actionError) ? actionError : [actionError ?? null];
		if (errors.some((error) => error && !previous.current.includes(error)))
			recoverFocus(ref.current);
		previous.current = errors;
	}, [actionError]);
	return (
		<Tag ref={ref} role="alert" tabIndex={-1} id={id} className={className}>
			{children}
		</Tag>
	);
}

/** Cancel disappears before the original button is usable. Resolve its ref after commit. */
export function useUploadFocus(busy: boolean) {
	const start = useRef<HTMLButtonElement>(null);
	const cancelled = useRef(false);
	useLayoutEffect(() => {
		if (busy || !cancelled.current) return;
		cancelled.current = false;
		recoverFocus(start.current);
	}, [busy]);
	return {
		start,
		onCancel: () => {
			cancelled.current = true;
		},
	};
}
