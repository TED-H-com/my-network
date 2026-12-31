import { type UseMutationResult, useMutation } from "@tanstack/react-query";
import { Camera, ImagePlus, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Link, useLocation } from "wouter";
import {
	type FaceCandidate,
	type FaceSearchResult,
	MAX_QUESTION_LENGTH,
} from "../../../shared/api.ts";
import { usePageHeader } from "../../app/PageHeader.tsx";
import { queryString } from "../../data/client.ts";
import { errorText } from "../../data/errors.ts";
import { overviewApi, usePerson, useSettings } from "../../data/overview.ts";
import { RECENT_SEARCHES } from "../../data/privacy.ts";
import { useT } from "../../i18n/index.tsx";
import {
	Badge,
	Button,
	Card,
	EmptyState,
	ErrorState,
	IconButton,
	SearchInput,
	SectionHeader,
	Skeleton,
	TextArea,
	useConfirm,
} from "../../ui/index.ts";
import { LimitButton, TextLimitScope } from "../../ui/textLimits.tsx";
import { faceBounds, parseRecent, type Recent, remember } from "./logic.ts";
import { OrgResults } from "./Organizations.tsx";
import { FaceNotice, linkStyle, PersonLink, Status, useOnline } from "./Shared.tsx";

function historyFromBrowser() {
	try {
		return parseRecent(localStorage.getItem(RECENT_SEARCHES));
	} catch {
		return [];
	}
}

function Candidate({ candidate, threshold }: { candidate: FaceCandidate; threshold: number }) {
	const t = useT();
	const person = usePerson(candidate.personId);
	return (
		<>
			<Status query={person} />
			{person.data && (
				<PersonLink person={person.data}>
					{t(candidate.similarity >= threshold ? "cards.likely" : "cards.possible")}
				</PersonLink>
			)}
		</>
	);
}

function Photo({
	file,
	threshold,
	lookup,
}: {
	file: File;
	threshold: number;
	lookup: UseMutationResult<FaceSearchResult, Error, File>;
}) {
	const t = useT();
	const online = useOnline();
	const [url, setUrl] = useState("");
	const [size, setSize] = useState<{ width: number; height: number }>();
	const [failed, fail] = useState(false);
	const { mutate, data, isPending, error } = lookup;
	useEffect(() => {
		const next = URL.createObjectURL(file);
		setUrl(next);
		return () => URL.revokeObjectURL(next);
	}, [file]);
	return (
		<div className="space-y-3" aria-live="polite">
			{failed ? (
				<ErrorState compact title={t("overview.imageError")} />
			) : (
				url && (
					<div className="relative overflow-hidden rounded-xl">
						<img
							src={url}
							alt={t("overview.queryImage")}
							className="block w-full"
							onError={() => fail(true)}
							onLoad={(event) => {
								const img = event.currentTarget;
								setSize({ width: img.naturalWidth, height: img.naturalHeight });
							}}
						/>
						{size &&
							data?.faces.map(({ box }, index) => (
								<span
									key={`${box.x}-${box.y}`}
									aria-hidden="true"
									className="absolute rounded border-2 border-on-accent ring-2 ring-brand-700"
									style={faceBounds(box, size.width, size.height)}
								>
									<span className="absolute top-0 left-0 rounded-br bg-brand-700 px-1 text-xs font-bold text-on-accent">
										{index + 1}
									</span>
								</span>
							))}
					</div>
				)
			)}
			{isPending && <Skeleton variant="card" />}
			{error && (
				<ErrorState
					compact
					actionError={error}
					description={errorText(t, error)}
					onRetry={online ? () => mutate(file) : undefined}
				/>
			)}
			{data?.faces.length === 0 && <EmptyState titleAs="h3" title={t("overview.noFaces")} />}
			{data?.faces.map(({ box, candidates }, index) => (
				<section key={`${box.x}-${box.y}`}>
					<SectionHeader title={t("overview.faceNumber", { number: index + 1 })} />
					{!candidates.length && (
						<p className="text-sm text-ink-secondary">{t("overview.noMatch")}</p>
					)}
					{candidates.map((candidate) => (
						<Candidate key={candidate.personId} candidate={candidate} threshold={threshold} />
					))}
				</section>
			))}
		</div>
	);
}

function PhotoPicker({ threshold }: { threshold: number }) {
	const t = useT();
	const camera = useRef<HTMLInputElement>(null);
	const upload = useRef<HTMLInputElement>(null);
	const online = useOnline();
	// Each selection starts a lookup. Only the latest selection owns the result,
	// even if an earlier upload is still in flight or Activity recreates the preview.
	const lookup = useMutation({ mutationFn: overviewApi.findFaces, gcTime: 0 });
	return (
		<>
			<div className="flex flex-wrap gap-2">
				{([camera, upload] as const).map((ref) => {
					const take = ref === camera;
					const label = t(take ? "overview.take" : "overview.upload");
					return (
						<div key={label}>
							<input
								ref={ref}
								hidden
								type="file"
								aria-label={label}
								accept="image/*"
								capture={take ? "environment" : undefined}
								onChange={(event) => {
									const file = event.target.files?.[0];
									if (file) lookup.mutate(file);
									event.target.value = "";
								}}
							/>
							<Button
								variant="secondary"
								leadingIcon={take ? Camera : ImagePlus}
								disabled={!online}
								onClick={() => ref.current?.click()}
							>
								{label}
							</Button>
						</div>
					);
				})}
			</div>
			{lookup.variables && (
				<Photo
					file={lookup.variables}
					threshold={threshold}
					lookup={lookup}
					key={lookup.submittedAt}
				/>
			)}
		</>
	);
}

function useOverviewSearch() {
	const t = useT();
	const [, navigate] = useLocation();
	const confirm = useConfirm();
	const settings = useSettings();
	const provider = settings.data?.ai.provider;
	const online = useOnline();
	const [recent, setRecent] = useState(historyFromBrowser);
	function update(items: Recent[]) {
		setRecent(items);
		try {
			if (items.length) localStorage.setItem(RECENT_SEARCHES, JSON.stringify(items));
			else localStorage.removeItem(RECENT_SEARCHES);
		} catch {
			// Storage can be disabled in private browsing. Keep this page usable.
		}
	}
	async function run(entry: Recent) {
		if (!entry.text || !online) return;
		if (
			entry.mode === "ask" &&
			(!provider ||
				!(await confirm({
					title: t("overview.ask"),
					description: t("overview.askCost", { provider }),
					confirmLabel: t("overview.askButton"),
				})))
		)
			return;
		update(remember(recent, entry));
		navigate(`/people${queryString({ [entry.mode]: entry.text })}`);
	}
	return { settings, provider, online, recent, update, run };
}

type OverviewSearch = ReturnType<typeof useOverviewSearch>;

function KeywordSearch({ search }: { search: OverviewSearch }) {
	const t = useT();
	const { online, run } = search;
	const [q, type] = useState("");
	const [keyword, lookup] = useState("");
	return (
		<>
			<form
				className="flex flex-wrap gap-2"
				onSubmit={(event) => {
					event.preventDefault();
					void run({ mode: "q", text: q.trim() });
				}}
			>
				<SearchInput
					className="min-w-36 flex-1"
					value={q}
					maxLength={200}
					label={t("overview.keywords")}
					placeholder={t("overview.keywords")}
					onValueChange={type}
					onSearch={(value) => lookup(value.trim())}
				/>
				<Button type="submit" disabled={!online || !q.trim()}>
					{t("overview.find")}
				</Button>
				{!q.trim() && (
					<p className="w-full text-sm text-ink-secondary">{t("overview.keywordsHint")}</p>
				)}
			</form>
			{keyword && <OrgResults filters={{ q: keyword }} />}
		</>
	);
}

function QuestionSearch({ search }: { search: OverviewSearch }) {
	const t = useT();
	const { settings, provider, online, run } = search;
	const [question, ask] = useState("");
	return (
		<Card className="space-y-3">
			<TextArea
				label={t("overview.ask")}
				rows={2}
				maxLength={MAX_QUESTION_LENGTH}
				lengthUnit="utf16"
				trimForLimit
				value={question}
				onValueChange={ask}
			/>
			{provider && !question.trim() && (
				<p className="text-sm text-ink-secondary">{t("overview.askHint")}</p>
			)}
			{provider ? (
				<LimitButton
					disabled={!online || !question.trim()}
					onClick={() => run({ mode: "ask", text: question.trim() })}
				>
					{t("overview.askButton")}
				</LimitButton>
			) : (
				settings.data && (
					<Link className={linkStyle} href="/settings">
						{t("overview.askSetup")}
					</Link>
				)
			)}
		</Card>
	);
}

function RecentSearches({ search }: { search: OverviewSearch }) {
	const t = useT();
	const { recent, provider, online, run, update } = search;
	if (!recent.length) return null;
	return (
		<section>
			<SectionHeader title={t("overview.historyTitle")} />
			<p className="text-sm text-ink-secondary">{t("overview.browser")}</p>
			{recent.map((entry) => (
				<div
					key={entry.mode + entry.text}
					className="flex items-center gap-2 border-b border-hairline"
				>
					<button
						type="button"
						className="min-h-11 min-w-0 flex-1 cursor-pointer text-left hover:text-brand-700 disabled:opacity-50"
						disabled={!online || (entry.mode === "ask" && !provider)}
						onClick={() => run(entry)}
					>
						{entry.mode === "ask" && <Badge>{t("overview.askButton")}</Badge>} {entry.text}
					</button>
					<IconButton
						variant="ghost"
						label={t("common.removeItem", { name: entry.text })}
						icon={X}
						onClick={() => update(recent.filter((item) => item !== entry))}
					/>
				</div>
			))}
		</section>
	);
}

export default function Search() {
	const t = useT();
	usePageHeader({ title: t("nav.search") });
	const search = useOverviewSearch();
	const { settings } = search;
	return (
		<div className="grid items-start gap-5 wrap-anywhere lg:grid-cols-2">
			<div className="space-y-5">
				<KeywordSearch search={search} />
				<Status query={settings} />
				<TextLimitScope>
					<QuestionSearch search={search} />
				</TextLimitScope>
				<RecentSearches search={search} />
			</div>
			<Card as="section" className="space-y-3">
				<SectionHeader title={t("overview.faceSearch")} />
				<p className="text-sm text-ink-secondary">{t("overview.privacy")}</p>
				{settings.data &&
					(settings.data.faceModels.state === "ready" ? (
						<PhotoPicker threshold={settings.data.face.strongThreshold} />
					) : (
						<FaceNotice state={settings.data.faceModels.state} />
					))}
			</Card>
		</div>
	);
}
