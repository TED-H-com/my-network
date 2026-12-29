import { Camera, Check, ClipboardCheck, Users } from "lucide-react";
import { Link, useLocation } from "wouter";
import { blobUrl, type Followup, type Dashboard as Summary } from "../../../shared/api.ts";
import { joinBilingual } from "../../../shared/bilingual.ts";
import { REVIEW_KINDS } from "../../../shared/vocab.ts";
import { usePageHeader } from "../../app/PageHeader.tsx";
import { overviewApi, useChange, useDashboard, useSettings } from "../../data/overview.ts";
import {
	formatDate,
	formatRelativeDay,
	joinSentences,
	useLanguage,
	useT,
} from "../../i18n/index.tsx";
import {
	Badge,
	Button,
	Card,
	EmptyState,
	ListRow,
	SectionHeader,
	useConfirm,
	useToast,
} from "../../ui/index.ts";
import { UsageNotice } from "../admin/Usage.tsx";
import { FaceNotice, linkStyle, PersonLink, Problem, Status, useOnline } from "./Shared.tsx";

function ReadAll({ count }: { count: number }) {
	const settings = useSettings();
	const provider = settings.data?.ai.provider;
	const t = useT();
	const confirm = useConfirm();
	const toast = useToast();
	const online = useOnline();
	const read = useChange(overviewApi.readWaiting, ({ queued }) =>
		toast.success(t("overview.queued", { count: queued })),
	);
	return (
		<>
			<Status query={settings} />
			<Problem error={read.error} />
			<Button
				size="sm"
				disabled={!online || !provider}
				loading={read.isPending}
				onClick={async () => {
					if (
						provider &&
						(await confirm({
							title: t("overview.readAll"),
							description: t("overview.readCost", { count, provider }),
							confirmLabel: t("overview.readAll"),
						}))
					)
						read.mutate(undefined);
				}}
			>
				{t("overview.readAll")}
			</Button>
		</>
	);
}

function Reminder({ item, today, reload }: { item: Followup; today: string; reload: () => void }) {
	const { language } = useLanguage();
	const t = useT();
	const online = useOnline();
	const contacted = useChange(overviewApi.contacted);
	const day = item.person.nextFollowupDate;
	return (
		<div className="py-3">
			<PersonLink person={item.person}>
				{day && (
					<span className="block font-medium text-brand-700">
						{formatDate(day, language)} · {formatRelativeDay(day, today, language)}
					</span>
				)}
				{item.note}
			</PersonLink>
			<div className="flex flex-wrap items-center gap-2">
				<Button
					size="sm"
					variant="secondary"
					leadingIcon={Check}
					disabled={!online}
					loading={contacted.isPending}
					onClick={() => contacted.mutate(item)}
				>
					{t("overview.contacted")}
				</Button>
			</div>
			<Problem error={contacted.error} reload={reload} />
		</div>
	);
}

function Pending({ data }: { data: Summary }) {
	const t = useT();
	const { language } = useLanguage();
	const { drafts, review } = data;
	const { skipped, failed } = drafts.unread;
	return (
		<Card as="section" padding="sm">
			<SectionHeader
				title={t("nav.review")}
				count={review.total}
				action={
					<Link className={linkStyle} href="/review">
						{t("overview.all")}
					</Link>
				}
			/>
			{review.total === 0 ? (
				<div className="flex items-center gap-2 pb-3 text-sm text-ink-secondary">
					<ClipboardCheck aria-hidden="true" className="size-4" />
					{t("overview.noReview")}
				</div>
			) : (
				REVIEW_KINDS.map(
					(kind) =>
						review.byKind[kind] > 0 && (
							<ListRow
								key={kind}
								title={<span className="whitespace-normal">{t(`overview.kind.${kind}`)}</span>}
								trailing={<Badge tone="brand">{review.byKind[kind]}</Badge>}
								href={`/review?kind=${kind}`}
							/>
						),
				)
			)}
			{drafts.count > 0 && (
				<div className="mt-3 border-t border-hairline pt-3">
					<SectionHeader
						title={t("overview.drafts")}
						count={drafts.count}
						action={
							<Link className={linkStyle} href="/cards?status=draft">
								{t("overview.all")}
							</Link>
						}
					/>
					{skipped + failed > 0 && (
						<div className="mb-4 space-y-2 rounded-xl bg-surface-subtle p-3 text-sm">
							{t("overview.unread", { skipped, failed })}
							<div>
								{data.aiConfigured ? (
									<ReadAll count={skipped + failed} />
								) : (
									<Link className={linkStyle} href="/cards?status=draft">
										{t("overview.manual")}
									</Link>
								)}
							</div>
						</div>
					)}
					<div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
						{drafts.items.map((card) => {
							const front = card.images.find((image) => image.side === "front") ?? card.images[0];
							return (
								<Link
									key={card.id}
									className="min-w-0 text-sm hover:underline"
									href={`/cards/${card.id}`}
								>
									{front && (
										<img
											loading="lazy"
											className="mb-1 aspect-[1.75] w-full rounded-lg bg-surface-subtle object-contain"
											alt={t("cards.cardAlt")}
											src={blobUrl(front.thumbSha ?? front.croppedSha ?? front.originalSha)}
										/>
									)}
									<span className="block truncate">
										{joinBilingual(card.name) ||
											joinBilingual(card.organization) ||
											formatDate(card.createdAt, language)}
									</span>
								</Link>
							);
						})}
					</div>
				</div>
			)}
		</Card>
	);
}

export default function Dashboard() {
	const t = useT();
	const [, navigate] = useLocation();
	usePageHeader({ title: t("nav.dashboard") });
	const query = useDashboard();
	const data = query.data;
	return (
		<div className="space-y-5 wrap-anywhere">
			<div className="flex flex-col gap-4 sm:flex-row sm:items-center">
				<Button size="lg" leadingIcon={Camera} onClick={() => navigate("/capture")}>
					{t("nav.capture")}
				</Button>
				{data && (
					<div className="grid flex-1 grid-cols-3 divide-x divide-hairline">
						{(["people", "organizations", "cards"] as const).map((key) => (
							<Link
								key={key}
								href={`/${key}`}
								className="text-center text-sm text-ink-secondary hover:text-brand-700"
							>
								<strong className="block text-xl tabular-nums text-ink-primary">
									{data.counts[key]}
								</strong>
								{t(`nav.${key}`)}
							</Link>
						))}
					</div>
				)}
			</div>
			<UsageNotice />
			<Status query={query} />
			{data && (
				<div className="grid grid-cols-1 items-start gap-5 lg:grid-cols-2">
					<div className="contents lg:block lg:space-y-5">
						{(!data.aiConfigured || !data.self || data.faceState !== "ready") && (
							<Card tinted padding="sm" className="flex flex-col items-start">
								{!data.aiConfigured && (
									<Link className={linkStyle} href="/settings">
										{joinSentences(t("overview.noAI"), t("nav.settings"))}
									</Link>
								)}
								<FaceNotice state={data.faceState} />
								{!data.self && (
									<Link className={linkStyle} href="/me">
										{t("overview.noSelf")}
									</Link>
								)}
							</Card>
						)}
						<Pending data={data} />
						<Card as="section" className="max-lg:order-last" padding="sm">
							<SectionHeader
								title={t("overview.recent")}
								action={
									<Link className={linkStyle} href="/people?sort=recent">
										{t("overview.all")}
									</Link>
								}
							/>
							{data.recentPeople.length === 0 ? (
								<EmptyState
									titleAs="h3"
									title={t("overview.noPeople")}
									icon={Users}
									action={
										<Link className={linkStyle} href="/capture">
											{t("nav.capture")}
										</Link>
									}
								/>
							) : (
								data.recentPeople.map((person) => (
									<PersonLink segments key={person.id} person={person} />
								))
							)}
						</Card>
					</div>
					<div className="contents lg:block lg:space-y-5">
						<Card as="section" padding="sm">
							<SectionHeader
								title={t("overview.followups")}
								action={
									<Link className={linkStyle} href="/people?followup=scheduled&sort=followup">
										{t("overview.all")}
									</Link>
								}
							/>
							{data.followups.dueCount + data.followups.upcomingCount > 0 ? (
								<p className="pb-3 text-sm text-ink-secondary">{t("overview.clearDate")}</p>
							) : (
								<p className="pb-3 text-sm text-ink-secondary">{t("overview.noFollowups")}</p>
							)}
							{(["due", "upcoming"] as const).map(
								(group) =>
									data.followups[group].length > 0 && (
										<div key={group} className="divide-y divide-hairline">
											<SectionHeader
												title={t(group === "due" ? "overview.due" : "overview.soon")}
												count={data.followups[`${group}Count`]}
											/>
											{data.followups[group].map((item) => (
												<Reminder
													key={item.person.id}
													item={item}
													today={data.today}
													reload={() => query.refetch()}
												/>
											))}
										</div>
									),
							)}
						</Card>
					</div>
				</div>
			)}
		</div>
	);
}
