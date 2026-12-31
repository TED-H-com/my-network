import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { CreditCard, Plus, ScanText } from "lucide-react";
import { useEffect, useState } from "react";
import { Link, useLocation, useRouter } from "wouter";
import { blobUrl, CARD_FILTERS, type CardSummary, type CardsQuery } from "../../shared/api.ts";
import { isEmptyBilingual } from "../../shared/bilingual.ts";
import { usePageHeader } from "../app/PageHeader.tsx";
import { useListPlace } from "../app/ResumePlace.tsx";
import { cardsApi } from "../data/cards.ts";
import { errorText } from "../data/errors.ts";
import { queryKeys } from "../data/keys.ts";
import { useSubmission } from "../data/submission.ts";
import { cardStatus, wallCardUrl, wallFilters, wallUrl } from "../features/cards/model.ts";
import {
	ManualNote,
	QueryError,
	useInvalidate,
	useOnline,
	useProvider,
} from "../features/cards/shared.tsx";
import { UploadBridge, UploadStatus } from "../features/cards/Uploads.tsx";
import { formatDate, useLanguage, useT } from "../i18n/index.tsx";
import {
	Badge,
	BilingualText,
	Button,
	Card,
	Checkbox,
	EmptyState,
	ErrorState,
	LoadMore,
	SearchInput,
	SegmentedControl,
	Skeleton,
	useConfirm,
	useToast,
} from "../ui/index.ts";

function ReadWaiting() {
	const t = useT();
	const confirm = useConfirm();
	const toast = useToast();
	const online = useOnline();
	const provider = useProvider();
	const dashboard = useQuery({ queryKey: queryKeys.dashboard, queryFn: cardsApi.dashboard });
	const [failed, setFailed] = useState(false);
	const invalidate = useInvalidate();
	const read = useSubmission({
		mutationFn: cardsApi.readWaiting,
		onSuccess: ({ queued }) => {
			invalidate();
			toast.success(t("cards.sent", { count: queued }));
		},
	});
	const unread = dashboard.data?.drafts.unread;
	if (provider.error || dashboard.error)
		return (
			<>
				<QueryError query={provider} />
				<QueryError query={dashboard} />
			</>
		);
	if (provider.data === null || dashboard.data?.aiConfigured === false) return <ManualNote />;
	if (!unread || !provider.data || !(unread.skipped + unread.failed)) return null;
	const count = unread.skipped + (failed ? unread.failed : 0);
	const start = async () => {
		if (
			await confirm({
				title: t("cards.read"),
				description: t("cards.bill", { count, provider: provider.data ?? "" }),
			})
		)
			read.mutate(failed);
	};
	return (
		<Card padding="sm" tinted className="flex flex-wrap items-center justify-between gap-3">
			<div>
				<p className="text-sm font-medium">{t("cards.unread", unread)}</p>
				{unread.failed > 0 && (
					<Checkbox
						label={t("cards.includeFailed")}
						checked={failed}
						disabled={read.isPending}
						onCheckedChange={setFailed}
					/>
				)}
			</div>
			<Button
				leadingIcon={ScanText}
				disabled={!online || !count}
				loading={read.isPending}
				onClick={start}
			>
				{t("cards.read")}
			</Button>
			{read.error && (
				<ErrorState
					compact
					description={errorText(t, read.error)}
					onRetry={online && count ? start : undefined}
				/>
			)}
		</Card>
	);
}

function Tile({ card, filter, q }: { card: CardSummary; filter: CardsQuery["status"]; q: string }) {
	const t = useT();
	const { language } = useLanguage();
	const front = card.images.find((image) => image.side === "front");
	const sha = front?.thumbSha ?? front?.croppedSha ?? front?.originalSha;
	const status = cardStatus(card);
	const tone = {
		failed: "danger",
		draft: "warning",
		confirmed: "success",
		processing: "brand",
		waiting: "neutral",
		archived: "neutral",
	} as const;
	return (
		<li data-place-id={card.id} className="min-w-0">
			<Link
				className="flex flex-col h-full rounded-2xl border border-hairline overflow-hidden hover:border-brand-500 wrap-anywhere"
				href={wallCardUrl(card.id, filter, q)}
			>
				{sha ? (
					<img
						loading="lazy"
						className="aspect-[5/3] w-full object-contain bg-surface-subtle"
						src={blobUrl(sha)}
						alt={t("capture.front")}
					/>
				) : (
					<CreditCard className="w-full aspect-[5/3]" />
				)}
				<div className="flex flex-col flex-1 gap-1.5 p-3">
					{isEmptyBilingual(card.name) ? (
						<span className="text-ink-secondary">{t("cards.unnamed")}</span>
					) : (
						<BilingualText value={card.name} />
					)}
					<BilingualText value={card.organization} size="sm" className="text-balance" />
					<div className="mt-auto pt-1 flex flex-col items-start gap-1 text-xs text-ink-secondary">
						<Badge tone={tone[status]}>{t(`cards.status.${status}`)}</Badge>
						{card.hasImportDraft && <span>{t("cards.imported")}</span>}
						{card.extractionStatus === "not_requested" && (
							<span>{t("cards.extraction.not_requested")}</span>
						)}
						{card.receivedDate && (
							<time dateTime={card.receivedDate}>{formatDate(card.receivedDate, language)}</time>
						)}
					</div>
				</div>
			</Link>
		</li>
	);
}

export function CardWall() {
	const t = useT();
	const online = useOnline();
	const { language } = useLanguage();
	const [, go] = useLocation();
	const router = useRouter();
	const { status = "active", q } = wallFilters(router.searchHook(router));
	const [text, setText] = useState(q);
	useEffect(() => {
		setText((current) => (current.trim() === q ? current : q));
	}, [q]);
	usePageHeader({ title: t("nav.cards") });
	const cards = useInfiniteQuery({
		queryKey: [...queryKeys.cards, { status, q }],
		...(q && { gcTime: 0 }),
		queryFn: ({ pageParam }) => cardsApi.list(status, pageParam, q),
		initialPageParam: null as string | null,
		getNextPageParam: (page) => page.nextCursor,
	});
	useListPlace(cards, cards.data?.pages.length);
	const items = cards.data?.pages.flatMap((page) => page.items);
	return (
		<div className="grid gap-4">
			<UploadBridge />
			<UploadStatus />
			<SegmentedControl
				fullWidth
				className={`max-w-lg [&>label]:min-h-11 [&>label]:px-1 ${language === "en" ? "max-[420px]:grid! max-[420px]:grid-cols-2" : "max-[360px]:grid! max-[360px]:grid-cols-2"}`}
				ariaLabel={t("cards.filter")}
				value={status}
				onChange={(value) => go(wallUrl(value, q), { replace: true })}
				options={CARD_FILTERS.map((value) => ({ value, label: t(`cards.status.${value}`) }))}
			/>
			<SearchInput
				label={t("cards.wallSearch")}
				placeholder={t("cards.searchPlaceholder")}
				autoComplete="off"
				maxLength={200}
				debounceMs={300}
				value={text}
				onValueChange={setText}
				onSearch={(value) => {
					if (value.trim() !== q) go(wallUrl(status, value.trim()), { replace: true });
				}}
			/>
			<ReadWaiting />
			<QueryError query={cards} />
			{cards.isPending && (
				<div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
					<Skeleton variant="card" />
					<Skeleton variant="card" />
				</div>
			)}
			{items?.length === 0 && (
				<EmptyState
					icon={CreditCard}
					className="min-w-0 wrap-anywhere"
					title={
						!q
							? t("cards.empty")
							: status === "active"
								? t("cards.noCardMatch", { q })
								: t("cards.noStatusMatch", { q, status: t(`cards.status.${status}`) })
					}
					action={
						<Button leadingIcon={Plus} onClick={() => go("/capture")}>
							{t("nav.capture")}
						</Button>
					}
				/>
			)}
			<ul className="grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-4">
				{items?.map((card) => (
					<Tile key={card.id} card={card} filter={status} q={q} />
				))}
			</ul>
			<LoadMore
				hasMore={online && cards.hasNextPage}
				loading={cards.isFetchingNextPage}
				onLoadMore={() => void cards.fetchNextPage()}
			/>
		</div>
	);
}
