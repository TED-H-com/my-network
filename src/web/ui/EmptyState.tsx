import type { ReactNode, Ref } from "react";
import { cx, type IconProp, renderIcon } from "./helpers.tsx";

export interface EmptyStateProps {
	readonly titleAs?: "h2" | "h3" | "p" | undefined;
	readonly icon?: IconProp | undefined;
	readonly title: ReactNode;
	readonly headingRef?: Ref<HTMLHeadingElement>;
	readonly description?: ReactNode | undefined;
	readonly action?: ReactNode | undefined;
	readonly className?: string | undefined;
}

export function EmptyState({
	titleAs: Title = "h2",
	icon,
	title,
	headingRef,
	description,
	action,
	className,
}: EmptyStateProps) {
	return (
		<div
			className={cx(
				"flex flex-col items-center justify-center rounded-[var(--radius-card)]",
				"border border-dashed border-hairline-strong bg-surface px-6 py-12 text-center",
				className,
			)}
		>
			{icon !== undefined && (
				<div className="mb-4 inline-flex size-12 items-center justify-center rounded-full bg-surface-tint text-brand-700">
					{renderIcon(icon, "size-6")}
				</div>
			)}
			<Title
				ref={headingRef}
				tabIndex={headingRef ? -1 : undefined}
				className="m-0 text-base font-semibold text-ink-primary"
			>
				{title}
			</Title>
			{description !== undefined && (
				<p className="m-0 mt-1.5 max-w-md text-sm leading-relaxed text-ink-secondary">
					{description}
				</p>
			)}
			{action !== undefined && <div className="mt-5">{action}</div>}
		</div>
	);
}
