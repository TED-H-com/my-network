import { useEffect, useRef } from "react";
import { useT } from "../i18n/index.tsx";
import { Button } from "./Button.tsx";
import { cx } from "./helpers.tsx";

export interface LoadMoreProps {
	readonly hasMore: boolean;
	readonly loading?: boolean | undefined;
	readonly onLoadMore: () => void;
	readonly autoLoad?: boolean | undefined;
	readonly rootMargin?: string | undefined;
	readonly label?: string | undefined;
	readonly className?: string | undefined;
}

export function LoadMore({
	hasMore,
	loading = false,
	onLoadMore,
	autoLoad = true,
	rootMargin = "200px",
	label,
	className,
}: LoadMoreProps) {
	const t = useT();
	const sentinelRef = useRef<HTMLDivElement>(null);
	const onLoadMoreRef = useRef(onLoadMore);
	onLoadMoreRef.current = onLoadMore;
	const loadingRef = useRef(loading);
	loadingRef.current = loading;

	useEffect(() => {
		if (!hasMore || !autoLoad || typeof IntersectionObserver === "undefined") return;
		const sentinel = sentinelRef.current;
		if (sentinel === null) return;

		const observer = new IntersectionObserver(
			(entries) => {
				const first = entries[0];
				if (first?.isIntersecting && !loadingRef.current) {
					onLoadMoreRef.current();
				}
			},
			{ rootMargin },
		);
		observer.observe(sentinel);
		return () => observer.disconnect();
	}, [hasMore, autoLoad, rootMargin]);

	if (!hasMore) return null;

	return (
		<div ref={sentinelRef} className={cx("flex justify-center py-4", className)}>
			<Button variant="secondary" loading={loading} onClick={onLoadMore}>
				{label ?? t("common.loadMore")}
			</Button>
		</div>
	);
}
