import { type ReactNode, useId } from "react";
import { cx, type IconProp, renderIcon } from "./helpers.tsx";

export interface SegmentedOption<T extends string = string> {
	readonly value: T;
	readonly label: ReactNode;
	readonly lang?: string | undefined;
	readonly icon?: IconProp | undefined;
	readonly disabled?: boolean | undefined;
}

export interface SegmentedControlProps<T extends string = string> {
	readonly options: readonly SegmentedOption<T>[];
	readonly value: T;
	readonly onChange: (value: T) => void;
	readonly ariaLabel?: string | undefined;
	readonly fullWidth?: boolean | undefined;
	readonly className?: string | undefined;
}

export function SegmentedControl<T extends string>({
	options,
	value,
	onChange,
	ariaLabel,
	fullWidth = false,
	className,
}: SegmentedControlProps<T>) {
	const groupName = useId();

	return (
		<fieldset
			aria-label={ariaLabel}
			className={cx(
				"m-0 min-w-0 inline-flex min-h-11 items-center gap-1 rounded-[var(--radius-control)]",
				"border border-hairline bg-surface-muted px-1",
				fullWidth && "flex w-full",
				className,
			)}
		>
			{options.map((option) => {
				const selected = option.value === value;
				return (
					<label
						key={option.value}
						lang={option.lang}
						className={cx(
							"relative inline-flex min-h-11 min-w-11 items-center justify-center gap-1.5 rounded-[10px] px-3 py-1.5",
							"text-sm font-medium transition-colors select-none",
							"has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-brand-500 has-[:focus-visible]:outline-offset-1",
							option.disabled ? "cursor-not-allowed opacity-50" : "cursor-pointer",
							fullWidth && "flex-1",
							selected
								? "border border-control-border bg-surface text-ink-primary"
								: "border border-transparent text-ink-secondary hover:text-ink-primary",
						)}
					>
						<input
							type="radio"
							name={groupName}
							value={option.value}
							checked={selected}
							disabled={option.disabled}
							onChange={() => onChange(option.value)}
							className="sr-only"
						/>
						{renderIcon(option.icon, "size-4 shrink-0")}
						<span>{option.label}</span>
					</label>
				);
			})}
		</fieldset>
	);
}
