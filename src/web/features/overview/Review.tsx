import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ClipboardCheck, UsersRound } from "lucide-react";
import { useEffect, useRef } from "react";
import { Link, useLocation, useSearch } from "wouter";
import type { DuplicateScan } from "../../../shared/api.ts";
import { REVIEW_KINDS } from "../../../shared/vocab.ts";
import { usePageHeader } from "../../app/PageHeader.tsx";
import { queryKeys } from "../../data/keys.ts";
import { overviewApi, useReview } from "../../data/overview.ts";
import { useSubmission } from "../../data/submission.ts";
import { useLanguage, useT } from "../../i18n/index.tsx";
import { Button, EmptyState, Select } from "../../ui/index.ts";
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
			<Problem error={change.error ?? query.error} />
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
				{pages?.flatMap((page) =>
					page.items.map((item, position) => (
						<Question
							key={item.id}
							item={item}
							page={page}
							position={position}
							reload={() => query.refetch()}
							highlighted={item.id === focusId}
						/>
					)),
				)}
			</ReviewNotices>
			{pages?.[0]?.items.length === 0 && (
				<EmptyState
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
