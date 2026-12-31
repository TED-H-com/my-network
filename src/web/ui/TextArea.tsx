import { type ReactNode, type Ref, type TextareaHTMLAttributes, useId } from "react";
import { FormField } from "./FormField.tsx";
import { cx, fieldBorder } from "./helpers.tsx";
import { type TextLimitOptions, useTextLimit } from "./textLimits.tsx";

export interface TextAreaProps
	extends TextareaHTMLAttributes<HTMLTextAreaElement>,
		TextLimitOptions {
	readonly ref?: Ref<HTMLTextAreaElement> | undefined;
	readonly label?: ReactNode | undefined;
	readonly hint?: ReactNode | undefined;
	readonly error?: ReactNode | undefined;
	readonly onValueChange?: ((value: string) => void) | undefined;
	readonly containerClassName?: string | undefined;
}

export function TextArea({
	ref,
	id,
	rows = 3,
	label,
	hint,
	error: fieldError,
	value,
	defaultValue,
	maxLength,
	lengthUnit,
	trimForLimit,
	onCompositionStart,
	onCompositionEnd,
	required = false,
	onValueChange,
	onChange,
	containerClassName,
	className,
	"aria-describedby": ariaDescribedBy,
	...rest
}: TextAreaProps) {
	const { message, control: input } = useTextLimit({
		ref,
		value,
		defaultValue,
		maxLength,
		lengthUnit,
		trimForLimit,
		onCompositionStart,
		onCompositionEnd,
		onChange,
		onValueChange,
	});
	const error = message ?? fieldError;
	const generatedId = useId();
	const inputId = id ?? generatedId;
	const hasError = error !== undefined && error !== null && error !== false && error !== "";
	const hasHint = hint !== undefined && hint !== null && hint !== false && hint !== "";
	const hintId = `${inputId}-hint`;
	const errorId = `${inputId}-error`;
	const describedBy = cx(ariaDescribedBy, hasError ? errorId : hasHint && hintId) || undefined;

	const control = (
		<textarea
			{...input}
			id={inputId}
			rows={rows}
			required={required}
			aria-invalid={hasError || undefined}
			aria-describedby={describedBy}
			className={cx(
				"min-h-[88px] w-full rounded-[var(--radius-control)] border bg-surface px-3.5 py-2.5",
				"text-base leading-relaxed text-ink-primary placeholder:text-ink-tertiary",
				"transition-colors focus:border-brand-500 resize-y",
				"disabled:bg-surface-subtle disabled:text-ink-tertiary disabled:cursor-not-allowed",
				hasError ? "border-danger-600" : fieldBorder,
				className,
			)}
			{...rest}
		/>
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
