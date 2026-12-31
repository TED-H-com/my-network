import { X } from "lucide-react";
import { type ReactNode, type Ref, useId, useRef } from "react";
import { createPortal } from "react-dom";
import { useT } from "../i18n/index.tsx";
import { cx } from "./helpers.tsx";
import { IconButton } from "./IconButton.tsx";
import { useModalOverlay } from "./overlay.ts";

export type DialogSize = "sm" | "md" | "lg";

export interface DialogProps {
	readonly open: boolean;
	readonly onClose: () => void;
	readonly title: ReactNode;
	readonly titleRef?: Ref<HTMLHeadingElement> | undefined;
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
	titleRef,
	description,
	children,
	footer,
	size = "md",
	dismissible = true,
	className,
}: DialogProps) {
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
				<ModalBody
					titleId={titleId}
					titleRef={titleRef}
					descId={descId}
					title={title}
					description={description}
					onClose={dismissible ? onClose : undefined}
				>
					{children}
				</ModalBody>

				{footer !== undefined && (
					<div className="flex shrink-0 flex-wrap items-center justify-end gap-2.5 border-t border-hairline bg-surface-subtle px-5 py-3.5">
						{footer}
					</div>
				)}
			</dialog>
		</div>,
		document.body,
	);
}

// Keep the close control and footer reachable even when a name fills several screens.
export function ModalBody({
	titleId,
	titleRef,
	descId,
	title,
	description,
	children,
	onClose,
	sheet = false,
}: Pick<DialogProps, "title" | "titleRef" | "description" | "children"> & {
	titleId: string;
	descId: string;
	onClose: (() => void) | undefined;
	sheet?: boolean;
}) {
	const t = useT();
	const padding = sheet ? "px-sheet" : "px-5";
	return (
		<>
			<div
				className={cx(
					"flex shrink-0 items-start justify-between gap-3 border-b border-hairline py-4",
					padding,
				)}
			>
				<h2
					id={titleId}
					ref={titleRef}
					tabIndex={titleRef ? -1 : undefined}
					className="m-0 max-h-[20dvh] min-w-0 flex-1 overflow-auto pt-1 text-lg font-semibold leading-snug wrap-anywhere text-ink-primary"
				>
					{title}
				</h2>
				{onClose && (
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
			{(description !== undefined || children !== undefined) && (
				<div
					className={cx(
						"min-h-0 flex-1 overflow-y-auto py-4",
						padding,
						sheet && "last:pb-[max(1rem,var(--safe-bottom))]",
					)}
				>
					{description !== undefined && (
						<p
							id={descId}
							className="m-0 mb-4 text-sm leading-relaxed wrap-anywhere text-ink-secondary last:mb-0"
						>
							{description}
						</p>
					)}
					{children}
				</div>
			)}
		</>
	);
}
