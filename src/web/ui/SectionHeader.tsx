import type { ReactNode, Ref } from "react";
import { cx } from "./helpers.tsx";

export interface SectionHeaderProps {
	readonly title: ReactNode;
	readonly headingRef?: Ref<HTMLHeadingElement>;
	readonly count?: number | undefined;
	readonly action?: ReactNode | undefined;
	readonly className?: string | undefined;
}

export function SectionHeader({ title, count, action, className, headingRef }: SectionHeaderProps) {
	return (
		<div className={cx("flex items-center justify-between gap-3 pb-2 pt-1", className)}>
			<div className="flex items-center gap-2">
				<h2
					ref={headingRef}
					tabIndex={headingRef ? -1 : undefined}
					className="m-0 text-[0.8125rem] font-semibold tracking-wider uppercase text-ink-secondary"
				>
					{title}
				</h2>
				{count !== undefined && count > 0 && (
					<span className="text-[0.8125rem] font-medium text-ink-tertiary">{count}</span>
				)}
			</div>
			{action !== undefined && <div className="shrink-0">{action}</div>}
		</div>
	);
}
