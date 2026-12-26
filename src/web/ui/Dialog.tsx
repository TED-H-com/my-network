import { X } from "lucide-react";
import { type ReactNode, useEffect, useId, useRef } from "react";
import { createPortal } from "react-dom";
import { useT } from "../i18n/index.tsx";
import { cx } from "./helpers.tsx";
import { IconButton } from "./IconButton.tsx";
import { acquireScrollLock, getFocusableElements, trapFocusOnTab } from "./overlay.ts";

export type DialogSize = "sm" | "md" | "lg";

export interface DialogProps {
	readonly open: boolean;
	readonly onClose: () => void;
	readonly title: ReactNode;
	readonly description?: ReactNode | undefined;
	readonly children?: ReactNode | undefined;
	readonly footer?: ReactNode | undefined;
	readonly size?: DialogSize | undefined;
	readonly dismissible?: boolean | undefined;
	readonly className?: string | undefined;
}

const SIZE_CLASSES: Readonly<Record<DialogSize, string>> = {
	sm: "max-w-sm",
	md: "max-w-lg",
	lg: "max-w-2xl",
};

export function Dialog({
	open,
	onClose,
	title,
	description,
	children,
	footer,
	size = "md",
	dismissible = true,
	className,
}: DialogProps) {
	const t = useT();
	const baseId = useId();
	const titleId = `${baseId}-title`;
	const descId = `${baseId}-desc`;
	const panelRef = useRef<HTMLDialogElement>(null);
	const onCloseRef = useRef(onClose);
	onCloseRef.current = onClose;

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
			previousFocused?.focus();
		};
	}, [open, dismissible]);

	if (!open || typeof document === "undefined") return null;

	return createPortal(
		<div
			data-print-hide
			onPointerDown={(event) => {
				if (dismissible && event.target === event.currentTarget) {
					onClose();
				}
			}}
			className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/35 p-4"
		>
			<dialog
				ref={panelRef}
				open
				aria-modal="true"
				aria-labelledby={titleId}
				aria-describedby={description !== undefined ? descId : undefined}
				tabIndex={-1}
				className={cx(
					"relative inset-auto m-0 flex max-h-[85dvh] w-full flex-col overflow-hidden p-0",
					"rounded-[var(--radius-card)] border border-hairline bg-surface text-ink-primary",
					"shadow-[var(--shadow-overlay)]",
					SIZE_CLASSES[size],
					className,
				)}
			>
				<div className="flex items-start justify-between gap-3 border-b border-hairline px-5 py-4">
					<div className="min-w-0 flex-1 pt-1">
						<h2 id={titleId} className="m-0 text-lg font-semibold leading-snug text-ink-primary">
							{title}
						</h2>
						{description !== undefined && (
							<p id={descId} className="m-0 mt-1 text-sm leading-relaxed text-ink-secondary">
								{description}
							</p>
						)}
					</div>
					{dismissible && (
						<IconButton
							icon={X}
							label={t("common.close")}
							variant="ghost"
							size="sm"
							onClick={onClose}
							className="-mr-1.5 -mt-1"
						/>
					)}
				</div>

				{children !== undefined && (
					<div className="flex-1 overflow-y-auto px-5 py-4">{children}</div>
				)}

				{footer !== undefined && (
					<div className="flex flex-wrap items-center justify-end gap-2.5 border-t border-hairline bg-surface-subtle px-5 py-3.5">
						{footer}
					</div>
				)}
			</dialog>
		</div>,
		document.body,
	);
}
