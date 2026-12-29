import { MoreHorizontal } from "lucide-react";
import {
	type KeyboardEvent as ReactKeyboardEvent,
	type ReactNode,
	type RefObject,
	useEffect,
	useId,
	useRef,
	useState,
} from "react";
import { useT } from "../i18n/index.tsx";
import { cx, type IconProp, renderIcon } from "./helpers.tsx";

export interface MenuItem {
	readonly id: string;
	readonly label: ReactNode;
	readonly icon?: IconProp | undefined;
	readonly danger?: boolean | undefined;
	readonly disabled?: boolean | undefined;
	readonly onSelect: () => void;
}

export interface MenuTriggerRenderProps {
	readonly ref: RefObject<HTMLButtonElement | null>;
	readonly id: string;
	readonly open: boolean;
	readonly "aria-haspopup": "menu";
	readonly "aria-expanded": boolean;
	readonly "aria-controls": string | undefined;
	readonly onClick: () => void;
	readonly onKeyDown: (event: ReactKeyboardEvent<HTMLButtonElement>) => void;
}

export interface MenuProps {
	readonly items: readonly MenuItem[];
	readonly label?: string | undefined;
	readonly triggerIcon?: IconProp | undefined;
	readonly triggerText?: ReactNode | undefined;
	readonly renderTrigger?: ((props: MenuTriggerRenderProps) => ReactNode) | undefined;
	readonly align?: "start" | "end" | undefined;
	readonly className?: string | undefined;
}

function useMenuVisibility() {
	const [open, setOpen] = useState(false);
	const containerRef = useRef<HTMLDivElement>(null);
	const triggerRef = useRef<HTMLButtonElement>(null);

	useEffect(() => {
		if (!open) return;
		const handlePointerDown = (event: PointerEvent) => {
			const target = event.target;
			if (
				containerRef.current !== null &&
				target instanceof Node &&
				!containerRef.current.contains(target)
			) {
				setOpen(false);
			}
		};
		const handleEscape = (event: KeyboardEvent) => {
			if (event.key === "Escape") {
				event.preventDefault();
				setOpen(false);
				triggerRef.current?.focus();
			}
		};
		document.addEventListener("pointerdown", handlePointerDown);
		document.addEventListener("keydown", handleEscape);
		return () => {
			document.removeEventListener("pointerdown", handlePointerDown);
			document.removeEventListener("keydown", handleEscape);
		};
	}, [open]);
	return { open, setOpen, containerRef, triggerRef };
}

function useMenu(items: MenuProps["items"]) {
	const baseId = useId();
	const triggerId = `${baseId}-trigger`;
	const menuId = `${baseId}-menu`;

	const { open, setOpen, containerRef, triggerRef } = useMenuVisibility();
	const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);

	const enabledIndices = items
		.map((item, idx) => (item.disabled ? -1 : idx))
		.filter((idx) => idx >= 0);

	const focusItemAt = (targetIdx: number | undefined) => {
		if (targetIdx === undefined) return;
		requestAnimationFrame(() => {
			// An item that took focus before the first frame keeps it.
			const active = document.activeElement;
			if (active instanceof HTMLButtonElement && itemRefs.current.includes(active)) return;
			itemRefs.current[targetIdx]?.focus();
		});
	};

	function closeAfterSelection() {
		// A dialog opened by the selection needs a return target that survives the menu.
		triggerRef.current?.focus();
		setOpen(false);
	}

	const handleTriggerKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
		if (event.key === "ArrowDown" || event.key === "Enter" || event.key === " ") {
			event.preventDefault();
			setOpen(true);
			focusItemAt(enabledIndices[0]);
		} else if (event.key === "ArrowUp") {
			event.preventDefault();
			setOpen(true);
			focusItemAt(enabledIndices.at(-1));
		}
	};

	const triggerProps: MenuTriggerRenderProps = {
		ref: triggerRef,
		id: triggerId,
		open,
		"aria-haspopup": "menu",
		"aria-expanded": open,
		"aria-controls": open ? menuId : undefined,
		onClick: () => {
			const next = !open;
			setOpen(next);
			if (next) focusItemAt(enabledIndices[0]);
		},
		onKeyDown: handleTriggerKeyDown,
	};

	return {
		containerRef,
		triggerProps,
		menuId,
		itemRefs,
		enabledIndices,
		setOpen,
		closeAfterSelection,
	};
}

type MenuState = ReturnType<typeof useMenu>;

function handleMenuKeyDown(
	{ enabledIndices, itemRefs, setOpen }: MenuState,
	event: ReactKeyboardEvent<HTMLDivElement>,
) {
	if (enabledIndices.length === 0) return;
	const activeEl = document.activeElement;
	const currentIdx =
		activeEl instanceof HTMLButtonElement ? itemRefs.current.indexOf(activeEl) : -1;
	const pos = enabledIndices.indexOf(currentIdx);

	if (event.key === "ArrowDown") {
		event.preventDefault();
		const nextPos = pos < 0 ? 0 : (pos + 1) % enabledIndices.length;
		itemRefs.current[enabledIndices[nextPos] ?? 0]?.focus();
	} else if (event.key === "ArrowUp") {
		event.preventDefault();
		const prevPos =
			pos < 0
				? enabledIndices.length - 1
				: (pos - 1 + enabledIndices.length) % enabledIndices.length;
		itemRefs.current[enabledIndices[prevPos] ?? 0]?.focus();
	} else if (event.key === "Home") {
		event.preventDefault();
		const first = enabledIndices[0];
		if (first !== undefined) itemRefs.current[first]?.focus();
	} else if (event.key === "End") {
		event.preventDefault();
		const last = enabledIndices.at(-1);
		if (last !== undefined) itemRefs.current[last]?.focus();
	} else if (event.key === "Tab") {
		setOpen(false);
	}
}

function MenuItems({
	menu,
	items,
	align,
}: Pick<MenuProps, "items" | "align"> & { menu: MenuState }) {
	const { menuId, triggerProps, itemRefs, closeAfterSelection } = menu;

	return (
		<div
			id={menuId}
			role="menu"
			aria-labelledby={triggerProps.id}
			onKeyDown={(event) => handleMenuKeyDown(menu, event)}
			className={cx(
				"absolute z-40 mt-1.5 min-w-48 rounded-[var(--radius-card)] border border-hairline bg-surface p-1.5",
				"shadow-[var(--shadow-popover)]",
				align === "end" ? "right-0" : "left-0",
			)}
		>
			{items.map((item, index) => (
				<button
					key={item.id}
					ref={(el) => {
						itemRefs.current[index] = el;
					}}
					type="button"
					role="menuitem"
					disabled={item.disabled}
					onClick={() => {
						closeAfterSelection();
						item.onSelect();
					}}
					className={cx(
						"flex min-h-11 w-full items-center gap-2.5 rounded-[10px] px-3 py-2 text-left text-sm font-medium",
						"transition-colors cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed",
						item.danger
							? "text-danger-700 hover:bg-danger-50 focus:bg-danger-50"
							: "text-ink-primary hover:bg-surface-subtle focus:bg-surface-subtle",
					)}
				>
					{item.icon !== undefined && renderIcon(item.icon, "size-4 shrink-0")}
					<span className="flex-1 truncate">{item.label}</span>
				</button>
			))}
		</div>
	);
}

export function Menu({
	items,
	label,
	triggerIcon,
	triggerText,
	renderTrigger,
	align = "end",
	className,
}: MenuProps) {
	const t = useT();
	const menu = useMenu(items);
	const { containerRef, triggerProps } = menu;
	const { ref: triggerRef, id: triggerId, open } = triggerProps;
	const resolvedLabel = label ?? t("common.openMenu");

	return (
		<div ref={containerRef} className={cx("relative inline-block", className)}>
			{renderTrigger !== undefined ? (
				renderTrigger(triggerProps)
			) : (
				<button
					ref={triggerRef}
					id={triggerId}
					type="button"
					title={triggerText === undefined ? resolvedLabel : undefined}
					aria-haspopup="menu"
					aria-expanded={open}
					aria-controls={triggerProps["aria-controls"]}
					onClick={triggerProps.onClick}
					onKeyDown={triggerProps.onKeyDown}
					className={cx(
						"inline-flex min-h-11 items-center justify-center gap-2 rounded-[var(--radius-control)]",
						"border border-control-border bg-surface text-sm font-medium text-ink-primary",
						"transition-colors hover:bg-surface-subtle active:bg-surface-muted cursor-pointer",
						triggerText !== undefined ? "px-3.5 py-2" : "w-11",
					)}
				>
					{renderIcon(triggerIcon ?? MoreHorizontal, "size-[18px] shrink-0")}
					{triggerText === undefined ? (
						<span className="sr-only">{resolvedLabel}</span>
					) : (
						<span>{triggerText}</span>
					)}
				</button>
			)}

			{open && <MenuItems menu={menu} items={items} align={align} />}
		</div>
	);
}
