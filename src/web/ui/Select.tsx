import { ChevronDown } from "lucide-react";
import { type ReactNode, type Ref, type SelectHTMLAttributes, useId } from "react";
import { FormField } from "./FormField.tsx";
import { cx } from "./helpers.tsx";

export interface SelectOption {
	readonly value: string;
	readonly label: string;
	readonly lang?: string | undefined;
	readonly disabled?: boolean | undefined;
}

export interface SelectProps extends SelectHTMLAttributes<HTMLSelectElement> {
	readonly ref?: Ref<HTMLSelectElement> | undefined;
	readonly options?: readonly SelectOption[] | undefined;
	readonly placeholder?: string | undefined;
	readonly label?: ReactNode | undefined;
	readonly hint?: ReactNode | undefined;
	readonly error?: ReactNode | undefined;
	readonly onValueChange?: ((value: string) => void) | undefined;
	readonly containerClassName?: string | undefined;
}

export function Select({
	ref,
	id,
	options,
	placeholder,
	label,
	hint,
	error,
	required = false,
	onValueChange,
	onChange,
	containerClassName,
	className,
	children,
	"aria-describedby": ariaDescribedBy,
	...rest
}: SelectProps) {
	const generatedId = useId();
	const selectId = id ?? generatedId;
	const hasError = error !== undefined && error !== null && error !== false && error !== "";
	const hasHint = hint !== undefined && hint !== null && hint !== false && hint !== "";
	const hintId = `${selectId}-hint`;
	const errorId = `${selectId}-error`;
	const describedBy = cx(ariaDescribedBy, hasError ? errorId : hasHint && hintId) || undefined;

	const control = (
		<div className="relative flex items-center">
			<select
				ref={ref}
				id={selectId}
				required={required}
				aria-invalid={hasError || undefined}
				aria-describedby={describedBy}
				onChange={(event) => {
					onChange?.(event);
					onValueChange?.(event.target.value);
				}}
				className={cx(
					"min-h-11 w-full appearance-none rounded-[var(--radius-control)] border bg-surface",
					"py-2.5 pl-3.5 pr-10 text-base text-ink-primary",
					"transition-colors focus:border-brand-500 cursor-pointer",
					"disabled:bg-surface-subtle disabled:text-ink-tertiary disabled:cursor-not-allowed",
					hasError ? "border-danger-600" : "border-hairline hover:border-hairline-strong",
					className,
				)}
				{...rest}
			>
				{placeholder !== undefined && (
					<option value="" disabled={required}>
						{placeholder}
					</option>
				)}
				{options !== undefined
					? options.map((opt) => (
							<option key={opt.value} value={opt.value} lang={opt.lang} disabled={opt.disabled}>
								{opt.label}
							</option>
						))
					: children}
			</select>
			<ChevronDown
				aria-hidden="true"
				className="pointer-events-none absolute right-3.5 size-4 text-ink-secondary"
			/>
		</div>
	);

	if (label === undefined && !hasHint && !hasError) {
		return control;
	}

	return (
		<FormField
			id={selectId}
			label={label}
			hint={hint}
			error={error}
			required={required}
			hintId={hintId}
			errorId={errorId}
			className={containerClassName}
		>
			{control}
		</FormField>
	);
}
