import { type InputHTMLAttributes, type ReactNode, type Ref, useId } from "react";
import { FormField } from "./FormField.tsx";
import { cx } from "./helpers.tsx";

export interface DateFieldProps extends Omit<InputHTMLAttributes<HTMLInputElement>, "type"> {
	readonly ref?: Ref<HTMLInputElement> | undefined;
	readonly label?: ReactNode | undefined;
	readonly hint?: ReactNode | undefined;
	readonly error?: ReactNode | undefined;
	readonly onValueChange?: ((value: string) => void) | undefined;
	readonly containerClassName?: string | undefined;
}

export function DateField({
	ref,
	id,
	label,
	hint,
	error,
	required = false,
	onValueChange,
	onChange,
	containerClassName,
	className,
	"aria-describedby": ariaDescribedBy,
	...rest
}: DateFieldProps) {
	const generatedId = useId();
	const inputId = id ?? generatedId;
	const hasError = error !== undefined && error !== null && error !== false && error !== "";
	const hasHint = hint !== undefined && hint !== null && hint !== false && hint !== "";
	const hintId = `${inputId}-hint`;
	const errorId = `${inputId}-error`;
	const describedBy = cx(ariaDescribedBy, hasError ? errorId : hasHint && hintId) || undefined;

	const control = (
		<input
			ref={ref}
			id={inputId}
			type="date"
			required={required}
			aria-invalid={hasError || undefined}
			aria-describedby={describedBy}
			onChange={(event) => {
				onChange?.(event);
				onValueChange?.(event.target.value);
			}}
			className={cx(
				"min-h-11 w-full rounded-[var(--radius-control)] border bg-surface px-3.5 py-2.5",
				"text-base text-ink-primary transition-colors focus:border-brand-500",
				"disabled:bg-surface-subtle disabled:text-ink-tertiary disabled:cursor-not-allowed",
				hasError ? "border-danger-600" : "border-hairline hover:border-hairline-strong",
				className,
			)}
			{...rest}
		/>
	);

	if (label === undefined && !hasHint && !hasError) {
		return control;
	}

	return (
		<FormField
			id={inputId}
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
