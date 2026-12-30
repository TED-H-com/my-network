import { Check, Minus } from "lucide-react";
import { type InputHTMLAttributes, type ReactNode, useEffect, useId, useRef } from "react";
import { cx } from "./helpers.tsx";

export interface CheckboxProps
	extends Omit<InputHTMLAttributes<HTMLInputElement>, "type" | "size"> {
	readonly label?: ReactNode | undefined;
	readonly description?: ReactNode | undefined;
	readonly indeterminate?: boolean | undefined;
	readonly onCheckedChange?: ((checked: boolean) => void) | undefined;
}

export function Checkbox({
	id,
	checked,
	defaultChecked,
	indeterminate = false,
	disabled = false,
	label,
	description,
	onCheckedChange,
	onChange,
	className,
	...rest
}: CheckboxProps) {
	const generatedId = useId();
	const inputId = id ?? generatedId;
	const inputRef = useRef<HTMLInputElement>(null);

	useEffect(() => {
		if (inputRef.current !== null) {
			inputRef.current.indeterminate = indeterminate;
		}
	}, [indeterminate]);

	return (
		<label
			htmlFor={inputId}
			className={cx(
				"inline-flex min-h-11 items-center gap-3 py-1.5 select-none",
				disabled ? "cursor-not-allowed opacity-55" : "cursor-pointer",
				className,
			)}
		>
			<span className="relative inline-flex size-5 shrink-0 items-center justify-center">
				<input
					ref={inputRef}
					id={inputId}
					type="checkbox"
					checked={checked}
					defaultChecked={defaultChecked}
					disabled={disabled}
					onChange={(event) => {
						onChange?.(event);
						onCheckedChange?.(event.target.checked);
					}}
					className={cx(
						"peer size-5 appearance-none rounded-md border border-control-border bg-surface",
						"transition-colors checked:border-brand-700 checked:bg-brand-700",
						"indeterminate:border-brand-700 indeterminate:bg-brand-700",
						"cursor-pointer disabled:cursor-not-allowed",
					)}
					{...rest}
				/>
				{indeterminate ? (
					<Minus
						aria-hidden="true"
						strokeWidth={2.75}
						className="pointer-events-none absolute size-3.5 text-on-accent"
					/>
				) : (
					<Check
						aria-hidden="true"
						strokeWidth={2.75}
						className="pointer-events-none absolute size-3.5 text-on-accent opacity-0 transition-opacity peer-checked:opacity-100"
					/>
				)}
			</span>
			{(label !== undefined || description !== undefined) && (
				<span className="flex flex-col">
					{label !== undefined && (
						<span className="text-base leading-snug text-ink-primary">{label}</span>
					)}
					{description !== undefined && (
						<span className="text-[0.8125rem] leading-snug text-ink-secondary">{description}</span>
					)}
				</span>
			)}
		</label>
	);
}
