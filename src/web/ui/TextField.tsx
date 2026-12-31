import { type InputHTMLAttributes, type ReactNode, type Ref, useId } from "react";
import { FormField } from "./FormField.tsx";
import { cx, fieldBorder } from "./helpers.tsx";
import { useTextLimit } from "./textLimits.tsx";

export interface TextFieldProps extends InputHTMLAttributes<HTMLInputElement> {
	readonly ref?: Ref<HTMLInputElement> | undefined;
	/** Match schemas that trim before validating length, without changing the input. */
	readonly trimForLimit?: boolean;
	readonly label?: ReactNode | undefined;
	readonly hint?: ReactNode | undefined;
	readonly actionError?: Error | null | undefined;
	readonly error?: ReactNode | undefined;
	readonly leading?: ReactNode | undefined;
	readonly trailing?: ReactNode | undefined;
	readonly onValueChange?: ((value: string) => void) | undefined;
	readonly containerClassName?: string | undefined;
}

export function TextField({
	ref,
	id,
	label,
	hint,
	actionError,
	error: fieldError,
	value,
	defaultValue,
	maxLength,
	trimForLimit,
	onCompositionStart,
	onCompositionEnd,
	required = false,
	leading,
	trailing,
	onValueChange,
	onChange,
	containerClassName,
	className,
	"aria-describedby": ariaDescribedBy,
	...rest
}: TextFieldProps) {
	const { message, control: input } = useTextLimit(
		{
			ref,
			value,
			defaultValue,
			maxLength,
			trimForLimit,
			onCompositionStart,
			onCompositionEnd,
			onChange,
			onValueChange,
		},
		rest.type === "search",
	);
	const error = message ?? fieldError;
	const generatedId = useId();
	const inputId = id ?? generatedId;
	const hasError = error !== undefined && error !== null && error !== false && error !== "";
	const hasHint = hint !== undefined && hint !== null && hint !== false && hint !== "";
	const hintId = `${inputId}-hint`;
	const errorId = `${inputId}-error`;
	const describedBy = cx(ariaDescribedBy, hasError ? errorId : hasHint && hintId) || undefined;

	const control = (
		<div className="relative flex items-center">
			{leading !== undefined && (
				<span className="pointer-events-none absolute left-3.5 inline-flex items-center text-ink-tertiary">
					{leading}
				</span>
			)}
			<input
				{...input}
				id={inputId}
				required={required}
				aria-invalid={hasError || undefined}
				aria-describedby={describedBy}
				className={cx(
					"min-h-11 w-full rounded-[var(--radius-control)] border bg-surface px-3.5 py-2.5",
					"text-base text-ink-primary placeholder:text-ink-tertiary",
					"transition-colors focus:border-brand-500",
					"disabled:bg-surface-subtle disabled:text-ink-tertiary disabled:cursor-not-allowed",
					hasError ? "border-danger-600" : fieldBorder,
					leading !== undefined && "pl-10",
					// The trailing slot holds a 44 px control (the search clear button).
					trailing !== undefined && "pr-13",
					className,
				)}
				{...rest}
			/>
			{trailing !== undefined && (
				<span className="absolute right-1.5 inline-flex items-center">{trailing}</span>
			)}
		</div>
	);

	if (
		containerClassName === undefined &&
		maxLength === undefined &&
		label === undefined &&
		!hasHint &&
		!hasError
	) {
		return control;
	}

	return (
		<FormField
			id={inputId}
			label={label}
			hint={hint}
			actionError={actionError}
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
