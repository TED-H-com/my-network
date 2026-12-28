import { type ChangeEvent, type ReactNode, useId, useState } from "react";
import { type Bilingual, normalizeBilingualPlacement } from "../../shared/bilingual.ts";
import { useT } from "../i18n/index.tsx";
import { cx } from "./helpers.tsx";

export interface BilingualFieldProps {
	readonly collapseLatin?: boolean;
	readonly id?: string | undefined;
	readonly value: Bilingual;
	readonly onChange: (next: Bilingual) => void;
	readonly label?: ReactNode | undefined;
	readonly hint?: ReactNode | undefined;
	readonly error?: ReactNode | undefined;
	readonly required?: boolean | undefined;
	readonly disabled?: boolean | undefined;
	readonly multiline?: boolean | undefined;
	readonly rows?: number | undefined;
	readonly normalizeOnBlur?: boolean | undefined;
	readonly localPlaceholder?: string | undefined;
	readonly latinPlaceholder?: string | undefined;
	readonly className?: string | undefined;
}

function useBilingualField({
	id,
	collapseLatin = false,
	value,
	onChange,
	hint,
	error,
	disabled = false,
	multiline = false,
	rows = 2,
	normalizeOnBlur = false,
}: BilingualFieldProps) {
	const [expanded, setExpanded] = useState(!!value.latin);
	const showLatin = !collapseLatin || expanded || !!value.latin;
	const generatedId = useId();
	const baseId = id ?? generatedId;
	const hintId = `${baseId}-hint`;
	const errorId = `${baseId}-error`;

	const hasError = error !== undefined && error !== null && error !== false && error !== "";
	const hasHint = hint !== undefined && hint !== null && hint !== false && hint !== "";
	const describedBy = cx(hasError && errorId, hasHint && hintId) || undefined;

	const inputClasses = cx(
		"min-h-11 w-full rounded-[var(--radius-control)] border bg-surface px-3.5 py-2.5",
		"text-base text-ink-primary placeholder:text-ink-tertiary",
		"transition-colors focus:border-brand-500",
		"disabled:bg-surface-subtle disabled:text-ink-tertiary disabled:cursor-not-allowed",
		hasError ? "border-danger-600" : "border-hairline hover:border-hairline-strong",
	);

	const handleBlur = () => {
		if (!normalizeOnBlur) return;
		const normalized = normalizeBilingualPlacement(value);
		if (normalized.local !== value.local || normalized.latin !== value.latin) {
			onChange(normalized);
		}
	};

	return {
		baseId,
		showLatin,
		setExpanded,
		hintId,
		errorId,
		hasError,
		hasHint,
		describedBy,
		disabled,
		multiline,
		rows,
		inputClasses,
		handleBlur,
		value,
		onChange,
	};
}

type FieldState = ReturnType<typeof useBilingualField>;

function ScriptInput({
	field,
	script,
	placeholder,
}: {
	field: FieldState;
	script: keyof Bilingual;
	placeholder: string | undefined;
}) {
	const t = useT();
	const { baseId, value, onChange, disabled, hasError, handleBlur, multiline, rows, inputClasses } =
		field;
	const id = `${baseId}-${script}`;
	const latin = script === "latin";
	const control = {
		id,
		value: value[script],
		disabled,
		"aria-invalid": hasError || undefined,
		"aria-describedby": field.describedBy,
		placeholder: placeholder ?? t(`bilingual.${script}Placeholder`),
		onChange(event: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) {
			const text = event.target.value;
			onChange(latin ? { local: value.local, latin: text } : { local: text, latin: value.latin });
		},
		onBlur: handleBlur,
	};
	return (
		<div className={latin ? "flex min-w-0 flex-col gap-1" : "flex flex-col gap-1"}>
			<label htmlFor={id} className="text-[13px] font-medium text-ink-secondary">
				{t(`bilingual.${script}Label`)}
			</label>
			{multiline ? (
				<textarea
					{...control}
					rows={rows}
					className={cx(inputClasses, "min-h-[76px] leading-relaxed resize-y")}
				/>
			) : (
				<input {...control} type="text" className={inputClasses} />
			)}
		</div>
	);
}

export function BilingualField(props: BilingualFieldProps) {
	const t = useT();
	const { label, hint, error, required = false, className } = props;
	const field = useBilingualField(props);
	const { showLatin, setExpanded, hintId, errorId, hasError, hasHint, describedBy } = field;
	return (
		<fieldset
			disabled={field.disabled}
			aria-describedby={describedBy}
			className={cx("m-0 min-w-0 border-0 p-0 flex flex-col gap-1.5", className)}
		>
			{label !== undefined && (
				<legend className="mb-0.5 p-0 text-sm font-medium text-ink-primary">
					{label}
					{required && (
						<span className="ml-1 text-danger-600" aria-hidden="true">
							*
						</span>
					)}
					{required && <span className="sr-only"> ({t("common.required")})</span>}
				</legend>
			)}

			<div className={cx("grid grid-cols-1 gap-3", showLatin && "sm:grid-cols-2")}>
				<ScriptInput field={field} script="local" placeholder={props.localPlaceholder} />
				{showLatin ? (
					<ScriptInput field={field} script="latin" placeholder={props.latinPlaceholder} />
				) : (
					<button
						type="button"
						className="min-h-11 cursor-pointer justify-self-start text-sm font-medium text-brand-700"
						onClick={() => setExpanded(true)}
					>
						{t("cards.moreFields")}
					</button>
				)}
			</div>
			{hasError && (
				<p id={errorId} role="alert" className="m-0 text-[13px] leading-snug text-danger-700">
					{error}
				</p>
			)}
			{hasHint && (
				<p
					id={hintId}
					hidden={hasError}
					className="m-0 text-[13px] leading-snug text-ink-secondary"
				>
					{hint}
				</p>
			)}
		</fieldset>
	);
}
