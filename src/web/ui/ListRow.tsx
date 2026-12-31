import { ChevronRight } from "lucide-react";
import type { ReactNode } from "react";
import { Link } from "wouter";
import { cx } from "./helpers.tsx";

export interface ListRowProps {
	readonly leading?: ReactNode | undefined;
	readonly title: ReactNode;
	readonly subtitle?: ReactNode | undefined;
	readonly trailing?: ReactNode | undefined;
	readonly chevron?: boolean | undefined;
	readonly placeId?: string | undefined;
	readonly href?: string | undefined;
	readonly onClick?: (() => void) | undefined;
	readonly disabled?: boolean | undefined;
	readonly className?: string | undefined;
}

export function ListRow({
	leading,
	title,
	subtitle,
	trailing,
	chevron,
	href,
	placeId,
	onClick,
	disabled = false,
	className,
}: ListRowProps) {
	const showChevron = chevron ?? href !== undefined;

	const inner = (
		<>
			{leading !== undefined && <span className="shrink-0">{leading}</span>}
			<span className="min-w-0 flex-1 text-left">
				<span className="block truncate text-base font-medium text-ink-primary">{title}</span>
				{subtitle !== undefined && (
					<span className="mt-0.5 block truncate text-[0.8125rem] text-ink-secondary">
						{subtitle}
					</span>
				)}
			</span>
			{trailing !== undefined && (
				<span className="shrink-0 text-[0.8125rem] text-ink-secondary">{trailing}</span>
			)}
			{showChevron && (
				<ChevronRight aria-hidden="true" className="size-4 shrink-0 text-ink-tertiary" />
			)}
		</>
	);

	const sharedClasses = cx(
		"flex min-h-12 w-full items-center gap-3.5 px-4 py-2.5 transition-colors",
		className,
	);

	if (href !== undefined && !disabled) {
		return (
			<Link
				data-place-id={placeId}
				href={href}
				onClick={onClick}
				className={cx(
					sharedClasses,
					"rounded-[var(--radius-control)] no-underline hover:bg-surface-subtle active:bg-surface-muted",
				)}
			>
				{inner}
			</Link>
		);
	}

	if (onClick !== undefined) {
		return (
			<button
				type="button"
				disabled={disabled}
				onClick={onClick}
				className={cx(
					sharedClasses,
					"rounded-[var(--radius-control)] bg-transparent cursor-pointer",
					"hover:bg-surface-subtle active:bg-surface-muted",
					"disabled:opacity-55 disabled:cursor-not-allowed",
				)}
			>
				{inner}
			</button>
		);
	}

	return <div className={sharedClasses}>{inner}</div>;
}
