import type { ReactNode } from "react";
import { cx } from "./helpers.tsx";

export type BadgeTone = "neutral" | "brand" | "success" | "warning" | "danger";

export interface BadgeProps {
	readonly tone?: BadgeTone | undefined;
	readonly className?: string | undefined;
	readonly children: ReactNode;
}

const TONE_CLASSES: Readonly<Record<BadgeTone, string>> = {
	neutral: "bg-surface-muted text-ink-secondary border-hairline",
	brand: "bg-surface-tint text-brand-700 border-brand-200",
	success: "bg-success-50 text-success-700 border-success-200",
	warning: "bg-warning-50 text-warning-700 border-warning-200",
	danger: "bg-danger-50 text-danger-700 border-danger-200",
};

export function Badge({ tone = "neutral", className, children }: BadgeProps) {
	return (
		<span
			className={cx(
				"inline-flex items-center justify-center rounded-full border px-2.5 py-0.5",
				"text-xs font-medium leading-tight whitespace-nowrap",
				TONE_CLASSES[tone],
				className,
			)}
		>
			{children}
		</span>
	);
}
