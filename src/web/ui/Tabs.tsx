import { type KeyboardEvent, type ReactNode, useId, useRef } from "react";
import { cx } from "./helpers.tsx";

export interface TabItem<T extends string = string> {
	readonly value: T;
	readonly label: ReactNode;
	readonly badge?: ReactNode | undefined;
	readonly disabled?: boolean | undefined;
	readonly content?: ReactNode | undefined;
}

export interface TabsProps<T extends string = string> {
	readonly tabs: readonly TabItem<T>[];
	readonly value: T;
	readonly onChange: (value: T) => void;
	readonly ariaLabel?: string | undefined;
	readonly className?: string | undefined;
	readonly panelClassName?: string | undefined;
}

export function Tabs<T extends string>({
	tabs,
	value,
	onChange,
	ariaLabel,
	className,
	panelClassName,
}: TabsProps<T>) {
	const baseId = useId();
	const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);

	const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
		const enabledIndices = tabs
			.map((tab, idx) => (tab.disabled ? -1 : idx))
			.filter((idx) => idx >= 0);
		if (enabledIndices.length === 0) return;

		let targetIdx: number | undefined;
		if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
			event.preventDefault();
			const pos = enabledIndices.indexOf(index);
			const delta = event.key === "ArrowRight" ? 1 : -1;
			const nextPos = (pos + delta + enabledIndices.length) % enabledIndices.length;
			targetIdx = enabledIndices[nextPos];
		} else if (event.key === "Home") {
			event.preventDefault();
			targetIdx = enabledIndices[0];
		} else if (event.key === "End") {
			event.preventDefault();
			targetIdx = enabledIndices.at(-1);
		}

		if (targetIdx !== undefined) {
			const nextTab = tabs[targetIdx];
			if (nextTab !== undefined) {
				onChange(nextTab.value);
				tabRefs.current[targetIdx]?.focus();
			}
		}
	};

	const activeTab = tabs.find((tab) => tab.value === value);
	const hasPanels = tabs.some((tab) => tab.content !== undefined);

	return (
		<div className={cx("flex flex-col", className)}>
			<div
				role="tablist"
				aria-label={ariaLabel}
				className="flex items-center gap-1 overflow-x-auto border-b border-hairline"
			>
				{tabs.map((tab, index) => {
					const selected = tab.value === value;
					const tabId = `${baseId}-tab-${tab.value}`;
					const panelId = `${baseId}-panel-${tab.value}`;

					return (
						<button
							key={tab.value}
							ref={(el) => {
								tabRefs.current[index] = el;
							}}
							id={tabId}
							type="button"
							role="tab"
							aria-selected={selected}
							aria-controls={hasPanels ? panelId : undefined}
							tabIndex={selected ? 0 : -1}
							disabled={tab.disabled}
							onClick={() => onChange(tab.value)}
							onKeyDown={(event) => handleKeyDown(event, index)}
							className={cx(
								"relative inline-flex min-h-11 shrink-0 items-center gap-2 border-b-2 px-3.5 py-2.5",
								"text-sm font-medium transition-colors select-none cursor-pointer",
								"disabled:opacity-50 disabled:cursor-not-allowed",
								selected
									? "border-brand-700 text-brand-700"
									: "border-transparent text-ink-secondary hover:text-ink-primary",
							)}
						>
							<span>{tab.label}</span>
							{tab.badge !== undefined && <span>{tab.badge}</span>}
						</button>
					);
				})}
			</div>

			{hasPanels && activeTab !== undefined && (
				<div
					id={`${baseId}-panel-${activeTab.value}`}
					role="tabpanel"
					aria-labelledby={`${baseId}-tab-${activeTab.value}`}
					className={cx("pt-4", panelClassName)}
				>
					{activeTab.content}
				</div>
			)}
		</div>
	);
}
