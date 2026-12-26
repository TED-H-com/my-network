import { cx } from "../ui/index.ts";

export interface BrandMarkProps {
	readonly className?: string | undefined;
}

/**
 * Original product mark: a horizontal business-card outline framing a person's head-and-shoulders
 * silhouette in deep blue (`#1e3a8a`) on white (`#ffffff`).
 */
export function BrandMark({ className }: BrandMarkProps) {
	return (
		<svg
			viewBox="0 0 64 64"
			fill="none"
			aria-hidden="true"
			className={cx("size-8 shrink-0", className)}
		>
			<rect
				x="2"
				y="2"
				width="60"
				height="60"
				rx="14"
				fill="#ffffff"
				stroke="#e2e8f0"
				strokeWidth="2"
			/>
			<rect
				x="9"
				y="15"
				width="46"
				height="34"
				rx="6"
				fill="#ffffff"
				stroke="#1e3a8a"
				strokeWidth="3.5"
			/>
			<circle cx="32" cy="26" r="5" fill="#1e3a8a" />
			<path
				d="M21.8 43c1.8-4.7 5.6-7.2 10.2-7.2s8.4 2.5 10.2 7.2"
				stroke="#1e3a8a"
				strokeWidth="3.5"
				strokeLinecap="round"
			/>
		</svg>
	);
}
