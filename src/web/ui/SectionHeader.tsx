import type { ReactNode } from "react";
import { cx } from "./helpers.tsx";

export interface SectionHeaderProps {
	readonly title: ReactNode;
	readonly count?: number | undefined;
	readonly action?: ReactNode | undefined;
	readonly className?: string | undefined;
}

export function SectionHeader({ title, count, action, className }: SectionHeaderProps) {
	return (
		<div className={cx("flex items-center justify-between gap-3 pb-2 pt-1", className)}>
			<div className="flex items-center gap-2">
				<h2 className="m-0 text-[13px] font-semibold tracking-wider uppercase text-ink-secondary">
					{title}
				</h2>
				{count !== undefined && count > 0 && (
					<span className="text-[13px] font-medium text-ink-tertiary">{count}</span>
				)}
			</div>
			{action !== undefined && <div className="shrink-0">{action}</div>}
		</div>
	);
}
