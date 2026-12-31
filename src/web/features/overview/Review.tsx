import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ClipboardCheck, UsersRound } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Link, useLocation, useSearch } from "wouter";
import type { DuplicateScan } from "../../../shared/api.ts";
import { REVIEW_KINDS } from "../../../shared/vocab.ts";
import { usePageHeader } from "../../app/PageHeader.tsx";
import { useListPlace } from "../../app/ResumePlace.tsx";
import { queryKeys } from "../../data/keys.ts";
import { overviewApi, useReview } from "../../data/overview.ts";
import { useSubmission } from "../../data/submission.ts";
import { useLanguage, useT } from "../../i18n/index.tsx";
import { Button, EmptyState, Select } from "../../ui/index.ts";
import { sharedFailure } from "../../ui/recoveryFocus.tsx";
import { scanMessage } from "./logic.ts";
import { Question } from "./Question.tsx";
import { ReviewNotices } from "./ReviewNotices.tsx";
import { linkStyle, More, Problem, Status, useOnline } from "./Shared.tsx";

function scanning(scan: DuplicateScan | null | undefined) {
	return scan?.state === "queued" || scan?.state === "running";
}

function ScanContacts() {
	const t = useT();
	const { language } = useLanguage();
	const online = useOnline();
	const client = useQueryClient();
	const query = useQuery({
		queryKey: queryKeys.duplicateScan,
		queryFn: overviewApi.duplicateScan,
		refetchInterval: (current) => (scanning(current.state.data) ? 1000 : false),
	});
	const change = useSubmission({
		mutationFn: (id: string | undefined) =>
			id ? overviewApi.cancelDuplicateScan(id) : overviewApi.startDuplicateScan(),
		onSuccess: () => client.invalidateQueries({ queryKey: queryKeys.duplicateScan }),
	});
	const scan = query.data;
	const active = scanning(scan);
	return (
		<div className="space-y-2">
			<div className="flex flex-wrap items-center gap-3">
				<Button
					variant="secondary"
					size="sm"
					leadingIcon={active ? undefined : UsersRound}
					disabled={!online || query.isPending}
					loading={change.isPending}
					onClick={() => change.mutate(active ? scan?.id : undefined)}
				>
					{t(active ? "common.cancel" : "overview.scan")}
				</Button>
				<p role="status" className="text-sm text-ink-secondary">
					{scan && scanMessage(scan, language)}
				</p>
			</div>
			<Problem {...sharedFailure([change], query.error)} />
		</div>
	);
}

export default function Review() {
	const t = useT();
	usePageHeader({ title: t("nav.review") });
	const [, navigate] = useLocation();
	const search = new URLSearchParams(useSearch());
	const filter = search.get("kind");
	const focusId = search.get("id");
	const kind = filter === "google" ? "google" : REVIEW_KINDS.find((value) => value === filter);
	const query = useReview(kind);
	useListPlace(query, query.data?.pages.length);
	const pages = query.data?.pages;
	// A link to one question (from a person page) brings it into view once it has loaded.
	const scrolledTo = useRef<string | null>(null);
	const loadedPages = pages?.length ?? 0;
	useEffect(() => {
		if (!focusId || loadedPages === 0 || scrolledTo.current === focusId) return;
		const target = document.getElementById(`review-${focusId}`);
		if (!target) return;
		scrolledTo.current = focusId;
		target.scrollIntoView({ block: "center" });
	}, [focusId, loadedPages]);
	// After this window's answer, focus goes to the question that takes its place once the list
	// drops it (a live refresh may come before or after the answer's reply). Answers from
	// elsewhere move no focus, and a user who moved to another control keeps it.
	const [advance, setAdvance] = useState<{ id: string; index: number; kind: typeof kind }>();
	const empty = useRef<HTMLHeadingElement>(null);
	useLayoutEffect(() => {
		if (!advance) return;
		const items = pages?.flatMap((page) => page.items) ?? [];
		if (advance.kind === kind && items.some((item) => item.id === advance.id)) return;
		setAdvance(undefined);
		if (advance.kind !== kind || document.activeElement !== document.body) return;
		const next = items[advance.index] ?? items.at(-1);
		const heading = next
			? document.getElementById(`review-${next.id}`)?.querySelector("h2")
			: empty.current;
		heading?.focus();
	}, [advance, kind, pages]);
	const counts = pages?.[0]?.counts;
	return (
		<div className="mx-auto max-w-3xl space-y-4 wrap-anywhere">
			<ScanContacts />
			<Select
				value={kind ?? ""}
				label={t("overview.filter")}
				placeholder={t("overview.all")}
				onValueChange={(next) => navigate(next ? `/review?kind=${next}` : "/review")}
				options={[
					{ value: "google", label: t("admin.google") },
					...REVIEW_KINDS.map((value) => ({
						value,
						label: t(`overview.kind.${value}`) + (counts?.[value] ? ` · ${counts[value]}` : ""),
					})),
				]}
			/>
			<Status query={query} />
			<ReviewNotices
				allFieldsLoaded={!!pages && !query.hasNextPage && (!kind || kind === "field_uncertain")}
			>
				{pages
					?.flatMap((page) => page.items.map((item, position) => ({ item, position, page })))
					.map(({ item, position, page }, index) => (
						<Question
							key={item.id}
							item={item}
							page={page}
							position={position}
							onAnswered={() => setAdvance({ id: item.id, index, kind })}
							reload={() => query.refetch()}
							highlighted={item.id === focusId}
						/>
					))}
			</ReviewNotices>
			{pages?.[0]?.items.length === 0 && (
				<EmptyState
					headingRef={empty}
					icon={ClipboardCheck}
					title={t("overview.noReview")}
					action={
						<Link className={linkStyle} href={kind ? "/review" : "/"}>
							{t(kind ? "overview.all" : "nav.dashboard")}
						</Link>
					}
				/>
			)}
			<More query={query} />
		</div>
	);
}
