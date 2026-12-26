import { type ReactNode, useId, useState } from "react";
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

export function BilingualField({
	id,
	collapseLatin = false,
	value,
	onChange,
	label,
	hint,
	error,
	required = false,
	disabled = false,
	multiline = false,
	rows = 2,
	normalizeOnBlur = false,
	localPlaceholder,
	latinPlaceholder,
	className,
}: BilingualFieldProps) {
	const t = useT();
	const [expanded, setExpanded] = useState(!!value.latin);
	const showLatin = !collapseLatin || expanded || !!value.latin;
	const generatedId = useId();
	const baseId = id ?? generatedId;
	const localId = `${baseId}-local`;
	const latinId = `${baseId}-latin`;
	const hintId = `${baseId}-hint`;
	const errorId = `${baseId}-error`;

	const hasError = error !== undefined && error !== null && error !== false && error !== "";
	const hasHint = hint !== undefined && hint !== null && hint !== false && hint !== "";
	const describedBy = hasError ? errorId : hasHint ? hintId : undefined;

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

	return (
		<fieldset
			disabled={disabled}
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
				<div className="flex flex-col gap-1">
					<label htmlFor={localId} className="text-[13px] font-medium text-ink-secondary">
						{t("bilingual.localLabel")}
					</label>
					{multiline ? (
						<textarea
							id={localId}
							rows={rows}
							value={value.local}
							disabled={disabled}
							aria-invalid={hasError || undefined}
							placeholder={localPlaceholder ?? t("bilingual.localPlaceholder")}
							onChange={(event) => onChange({ local: event.target.value, latin: value.latin })}
							onBlur={handleBlur}
							className={cx(inputClasses, "min-h-[76px] leading-relaxed resize-y")}
						/>
					) : (
						<input
							id={localId}
							type="text"
							value={value.local}
							disabled={disabled}
							aria-invalid={hasError || undefined}
							placeholder={localPlaceholder ?? t("bilingual.localPlaceholder")}
							onChange={(event) => onChange({ local: event.target.value, latin: value.latin })}
							onBlur={handleBlur}
							className={inputClasses}
						/>
					)}
				</div>

				{showLatin ? (
					<div className="flex min-w-0 flex-col gap-1">
						<label htmlFor={latinId} className="text-[13px] font-medium text-ink-secondary">
							{t("bilingual.latinLabel")}
						</label>
						{multiline ? (
							<textarea
								id={latinId}
								rows={rows}
								value={value.latin}
								disabled={disabled}
								aria-invalid={hasError || undefined}
								placeholder={latinPlaceholder ?? t("bilingual.latinPlaceholder")}
								onChange={(event) => onChange({ local: value.local, latin: event.target.value })}
								onBlur={handleBlur}
								className={cx(inputClasses, "min-h-[76px] leading-relaxed resize-y")}
							/>
						) : (
							<input
								id={latinId}
								type="text"
								value={value.latin}
								disabled={disabled}
								aria-invalid={hasError || undefined}
								placeholder={latinPlaceholder ?? t("bilingual.latinPlaceholder")}
								onChange={(event) => onChange({ local: value.local, latin: event.target.value })}
								onBlur={handleBlur}
								className={inputClasses}
							/>
						)}
					</div>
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
			{hasError ? (
				<p id={errorId} role="alert" className="m-0 text-[13px] leading-snug text-danger-700">
					{error}
				</p>
			) : (
				hasHint && (
					<p id={hintId} className="m-0 text-[13px] leading-snug text-ink-secondary">
						{hint}
					</p>
				)
			)}
		</fieldset>
	);
}
