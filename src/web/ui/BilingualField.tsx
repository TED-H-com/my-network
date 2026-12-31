import { type ReactNode, useId, useState } from "react";
import { type Bilingual, normalizeBilingualPlacement } from "../../shared/bilingual.ts";
import { useT } from "../i18n/index.tsx";
import { cx } from "./helpers.tsx";
import { TextArea } from "./TextArea.tsx";
import { TextField } from "./TextField.tsx";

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
	readonly maxLength?: number | undefined;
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
	maxLength,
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
		maxLength,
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
	const { baseId, value, onChange, disabled, hasError, handleBlur, multiline, rows, maxLength } =
		field;
	const control = {
		id: `${baseId}-${script}`,
		label: t(`bilingual.${script}Label`),
		value: value[script],
		maxLength,
		disabled,
		...(hasError && { "aria-invalid": true }),
		"aria-describedby": field.describedBy,
		placeholder: placeholder ?? t(`bilingual.${script}Placeholder`),
		onValueChange: (text: string) => onChange({ ...value, [script]: text }),
		onBlur: handleBlur,
		containerClassName: "min-w-0",
		className: "aria-invalid:border-danger-600",
	};
	return multiline ? <TextArea {...control} rows={rows} /> : <TextField {...control} type="text" />;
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
				<p id={errorId} role="alert" className="m-0 text-[0.8125rem] leading-snug text-danger-700">
					{error}
				</p>
			)}
			{hasHint && (
				<p
					id={hintId}
					hidden={hasError}
					className="m-0 text-[0.8125rem] leading-snug text-ink-secondary"
				>
					{hint}
				</p>
			)}
		</fieldset>
	);
}
