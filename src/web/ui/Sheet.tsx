import { type ReactNode, useId, useRef } from "react";
import { createPortal } from "react-dom";
import { ModalBody } from "./Dialog.tsx";
import { cx } from "./helpers.tsx";
import { useModalOverlay } from "./overlay.ts";

export interface SheetProps {
	readonly open: boolean;
	readonly onClose: () => void;
	readonly title: ReactNode;
	readonly description?: ReactNode | undefined;
	readonly children?: ReactNode | undefined;
	readonly footer?: ReactNode | undefined;
	readonly dismissible?: boolean | undefined;
	readonly className?: string | undefined;
}

export function Sheet({
	open,
	onClose,
	title,
	description,
	children,
	footer,
	dismissible = true,
	className,
}: SheetProps) {
	const baseId = useId();
	const titleId = `${baseId}-title`;
	const descId = `${baseId}-desc`;
	const panelRef = useRef<HTMLDialogElement>(null);
	const onCloseRef = useRef(onClose);
	onCloseRef.current = onClose;

	useModalOverlay(open, dismissible, panelRef, onCloseRef);

	if (!open || typeof document === "undefined") return null;

	return createPortal(
		<div
			data-print-hide
			onPointerDown={(event) => {
				if (dismissible && event.target === event.currentTarget) {
					onClose();
				}
			}}
			className="fixed inset-0 z-50 flex items-end bg-slate-950/35 md:items-stretch md:justify-end"
		>
			<dialog
				ref={panelRef}
				open
				aria-modal="true"
				aria-labelledby={titleId}
				aria-describedby={description !== undefined ? descId : undefined}
				tabIndex={-1}
				className={cx(
					"relative inset-auto m-0 flex w-full flex-col overflow-hidden bg-surface p-0 text-ink-primary",
					"shadow-[var(--shadow-overlay)]",
					"max-h-[85dvh] rounded-t-[var(--radius-card)] border-t border-hairline",
					"md:h-full md:max-h-none md:max-w-md md:rounded-none md:border-t-0 md:border-l",
					className,
				)}
			>
				<div
					aria-hidden="true"
					className="mx-auto mt-2.5 h-1 w-10 shrink-0 rounded-full bg-hairline-strong md:hidden"
				/>

				<ModalBody
					titleId={titleId}
					descId={descId}
					title={title}
					description={description}
					onClose={dismissible ? onClose : undefined}
					sheet
				>
					{children}
				</ModalBody>

				{footer !== undefined && (
					<div className="flex shrink-0 flex-wrap items-center justify-end gap-2.5 border-t border-hairline bg-surface-subtle px-sheet pt-3.5 pb-[max(0.875rem,var(--safe-bottom))]">
						{footer}
					</div>
				)}
			</dialog>
		</div>,
		document.body,
	);
}
