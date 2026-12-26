import type { HTMLAttributes, ReactNode } from "react";
import { cx } from "./helpers.tsx";

export type CardPadding = "none" | "sm" | "md" | "lg";

export interface CardProps extends HTMLAttributes<HTMLElement> {
	readonly as?: "div" | "section" | "article" | "li" | undefined;
	readonly padding?: CardPadding | undefined;
	readonly tinted?: boolean | undefined;
	readonly children?: ReactNode | undefined;
}

const PADDING_CLASSES: Readonly<Record<CardPadding, string>> = {
	none: "",
	sm: "p-3.5",
	md: "p-5",
	lg: "p-6",
};

export function Card({
	as: Element = "div",
	padding = "md",
	tinted = false,
	className,
	children,
	...rest
}: CardProps) {
	return (
		<Element
			className={cx(
				"rounded-[var(--radius-card)] border border-hairline overflow-hidden",
				tinted ? "bg-surface-tint" : "bg-surface",
				PADDING_CLASSES[padding],
				className,
			)}
			{...rest}
		>
			{children}
		</Element>
	);
}
