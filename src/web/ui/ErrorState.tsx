import { AlertCircle, RotateCw } from "lucide-react";
import type { ReactNode } from "react";
import { useT } from "../i18n/index.tsx";
import { Button } from "./Button.tsx";
import { cx } from "./helpers.tsx";
import { type ActionError, Alert } from "./recoveryFocus.tsx";

export interface ErrorStateProps {
	/** Only action failures should take lost focus. */
	readonly actionError?: ActionError | undefined;
	readonly titleAs?: "h2" | "h3" | "p" | undefined;
	readonly title?: ReactNode | undefined;
	readonly description?: ReactNode | undefined;
	readonly onRetry?: (() => void) | undefined;
	readonly retryLabel?: string | undefined;
	readonly compact?: boolean | undefined;
	readonly className?: string | undefined;
}

export function ErrorState({
	actionError,
	titleAs: Title = "h2",
	title,
	description,
	onRetry,
	retryLabel,
	compact = false,
	className,
}: ErrorStateProps) {
	const t = useT();
	const resolvedTitle = title ?? t("common.errorTitle");
	const resolvedDescription = description ?? (compact ? undefined : t("common.errorDescription"));

	if (compact) {
		return (
			<Alert
				actionError={actionError}
				className={cx(
					"flex flex-wrap items-center justify-between gap-3 rounded-[var(--radius-control)]",
					"border border-danger-200 bg-danger-50 px-4 py-3 text-sm text-danger-800",
					className,
				)}
			>
				<div className="flex items-center gap-2.5">
					<AlertCircle aria-hidden="true" className="size-4 shrink-0 text-danger-700" />
					<div>
						<span className="font-medium">{resolvedTitle}</span>
						{resolvedDescription !== undefined && (
							<span className="ml-1.5 text-danger-700">{resolvedDescription}</span>
						)}
					</div>
				</div>
				{onRetry !== undefined && (
					<Button variant="secondary" size="sm" leadingIcon={RotateCw} onClick={onRetry}>
						{retryLabel ?? t("common.retry")}
					</Button>
				)}
			</Alert>
		);
	}

	return (
		<Alert
			actionError={actionError}
			className={cx(
				"flex flex-col items-center justify-center rounded-[var(--radius-card)]",
				"border border-danger-200 bg-danger-50/50 px-6 py-10 text-center",
				className,
			)}
		>
			<div className="mb-3 inline-flex size-11 items-center justify-center rounded-full bg-danger-50 text-danger-700">
				<AlertCircle aria-hidden="true" className="size-5" />
			</div>
			<Title className="m-0 text-base font-semibold text-ink-primary">{resolvedTitle}</Title>
			{resolvedDescription !== undefined && (
				<p className="m-0 mt-1.5 max-w-md text-sm leading-relaxed text-ink-secondary">
					{resolvedDescription}
				</p>
			)}
			{onRetry !== undefined && (
				<div className="mt-5">
					<Button variant="secondary" size="sm" leadingIcon={RotateCw} onClick={onRetry}>
						{retryLabel ?? t("common.retry")}
					</Button>
				</div>
			)}
		</Alert>
	);
}
