import { useT } from "../i18n/index.tsx";
import { cx } from "./helpers.tsx";

export type SpinnerSize = "sm" | "md" | "lg";

export interface SpinnerProps {
	readonly size?: SpinnerSize | undefined;
	readonly label?: string | undefined;
	readonly decorative?: boolean | undefined;
	readonly className?: string | undefined;
}

const SIZE_CLASSES: Readonly<Record<SpinnerSize, string>> = {
	sm: "size-4",
	md: "size-5",
	lg: "size-7",
};

export function Spinner({ size = "md", label, decorative = false, className }: SpinnerProps) {
	const t = useT();
	const resolvedLabel = label ?? t("common.loading");

	const svg = (
		<svg
			viewBox="0 0 24 24"
			fill="none"
			aria-hidden="true"
			className={cx("animate-spin text-current", SIZE_CLASSES[size], className)}
		>
			<circle
				cx="12"
				cy="12"
				r="9"
				stroke="currentColor"
				strokeWidth="2.5"
				className="opacity-25"
			/>
			<path
				d="M21 12a9 9 0 0 0-9-9"
				stroke="currentColor"
				strokeWidth="2.5"
				strokeLinecap="round"
			/>
		</svg>
	);

	if (decorative) return svg;

	return (
		<output aria-label={resolvedLabel} className="inline-flex items-center justify-center">
			{svg}
		</output>
	);
}
