import { cx } from "./helpers.tsx";

export type SkeletonVariant = "line" | "circle" | "card" | "rect";

export interface SkeletonProps {
	readonly variant?: SkeletonVariant | undefined;
	readonly lines?: number | undefined;
	readonly className?: string | undefined;
}

const LINE_KEYS = ["line-1", "line-2", "line-3", "line-4", "line-5", "line-6", "line-7", "line-8"];

export function Skeleton({ variant = "line", lines = 1, className }: SkeletonProps) {
	if (variant === "circle") {
		return (
			<div
				aria-hidden="true"
				className={cx("size-10 animate-pulse rounded-full bg-surface-muted", className)}
			/>
		);
	}

	if (variant === "card") {
		return (
			<div
				aria-hidden="true"
				className={cx(
					"h-36 w-full animate-pulse rounded-[var(--radius-card)] border border-hairline bg-surface-muted",
					className,
				)}
			/>
		);
	}

	if (variant === "rect") {
		return (
			<div
				aria-hidden="true"
				className={cx(
					"h-11 w-full animate-pulse rounded-[var(--radius-control)] bg-surface-muted",
					className,
				)}
			/>
		);
	}

	if (lines <= 1) {
		return (
			<div
				aria-hidden="true"
				className={cx("h-4 w-full animate-pulse rounded-md bg-surface-muted", className)}
			/>
		);
	}

	const count = Math.min(lines, LINE_KEYS.length);
	const keys = LINE_KEYS.slice(0, count);

	return (
		<div aria-hidden="true" className={cx("flex flex-col gap-2.5", className)}>
			{keys.map((key, idx) => (
				<div
					key={key}
					className={cx(
						"h-4 animate-pulse rounded-md bg-surface-muted",
						idx === count - 1 ? "w-2/3" : "w-full",
					)}
				/>
			))}
		</div>
	);
}
