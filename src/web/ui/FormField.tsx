import type { ReactNode } from "react";
import { useT } from "../i18n/index.tsx";
import { cx } from "./helpers.tsx";
import { Alert } from "./recoveryFocus.tsx";

export interface FormFieldProps {
	readonly id?: string | undefined;
	readonly label?: ReactNode | undefined;
	readonly hint?: ReactNode | undefined;
	readonly actionError?: Error | null | undefined;
	readonly error?: ReactNode | undefined;
	readonly required?: boolean | undefined;
	readonly hintId?: string | undefined;
	readonly errorId?: string | undefined;
	readonly className?: string | undefined;
	readonly children: ReactNode;
}

export function FormField({
	id,
	label,
	hint,
	actionError,
	error,
	required = false,
	hintId,
	errorId,
	className,
	children,
}: FormFieldProps) {
	const t = useT();
	const hasError = error !== undefined && error !== null && error !== false && error !== "";
	const hasHint = hint !== undefined && hint !== null && hint !== false && hint !== "";

	return (
		<div className={cx("flex flex-col gap-1.5", className)}>
			{label !== undefined && (
				<div className="flex items-baseline justify-between gap-2">
					{id !== undefined ? (
						<label htmlFor={id} className="text-sm font-medium text-ink-primary">
							{label}
							{required && (
								<span className="ml-1 text-danger-600" aria-hidden="true">
									*
								</span>
							)}
							{required && <span className="sr-only"> ({t("common.required")})</span>}
						</label>
					) : (
						<span className="text-sm font-medium text-ink-primary">
							{label}
							{required && (
								<span className="ml-1 text-danger-600" aria-hidden="true">
									*
								</span>
							)}
							{required && <span className="sr-only"> ({t("common.required")})</span>}
						</span>
					)}
				</div>
			)}

			{children}

			{hasError ? (
				<Alert
					as="p"
					actionError={actionError}
					id={errorId}
					className="m-0 text-[0.8125rem] leading-snug text-danger-700"
				>
					{error}
				</Alert>
			) : (
				hasHint && (
					<p id={hintId} className="m-0 text-[0.8125rem] leading-snug text-ink-secondary">
						{hint}
					</p>
				)
			)}
		</div>
	);
}
