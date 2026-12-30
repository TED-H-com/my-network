import { type ReactNode, useId } from "react";
import { cx } from "./helpers.tsx";

export interface SwitchProps {
	readonly id?: string | undefined;
	readonly checked: boolean;
	readonly onCheckedChange: (checked: boolean) => void;
	readonly label?: ReactNode | undefined;
	readonly description?: ReactNode | undefined;
	readonly disabled?: boolean | undefined;
	readonly ariaLabel?: string | undefined;
	readonly className?: string | undefined;
}

export function Switch({
	id,
	checked,
	onCheckedChange,
	label,
	description,
	disabled = false,
	ariaLabel,
	className,
}: SwitchProps) {
	const generatedId = useId();
	const switchId = id ?? generatedId;
	const labelId = `${switchId}-label`;

	const button = (
		<button
			id={switchId}
			type="button"
			role="switch"
			aria-checked={checked}
			aria-label={ariaLabel}
			aria-labelledby={ariaLabel === undefined && label !== undefined ? labelId : undefined}
			disabled={disabled}
			onClick={() => onCheckedChange(!checked)}
			className="inline-flex h-11 w-12 shrink-0 items-center rounded-full cursor-pointer disabled:cursor-not-allowed disabled:opacity-55"
		>
			<span
				className={cx(
					"inline-flex h-7 w-full items-center rounded-full border p-0.5 transition-colors",
					checked ? "border-brand-700 bg-brand-700" : "border-control-border bg-control-border",
				)}
			>
				<span
					aria-hidden="true"
					className={cx(
						"size-5 rounded-full bg-on-accent transition-transform",
						checked ? "translate-x-5" : "translate-x-0",
					)}
				/>
			</span>
		</button>
	);

	if (label === undefined && description === undefined) {
		return <span className={cx("inline-flex min-h-11 items-center", className)}>{button}</span>;
	}

	return (
		<div
			className={cx(
				"flex min-h-11 items-center justify-between gap-4",
				disabled && "opacity-55",
				className,
			)}
		>
			<label
				id={labelId}
				htmlFor={switchId}
				className={cx(
					"flex flex-col select-none",
					disabled ? "cursor-not-allowed" : "cursor-pointer",
				)}
			>
				{label !== undefined && (
					<span className="text-base leading-snug text-ink-primary">{label}</span>
				)}
				{description !== undefined && (
					<span className="text-[0.8125rem] leading-snug text-ink-secondary">{description}</span>
				)}
			</label>
			{button}
		</div>
	);
}
