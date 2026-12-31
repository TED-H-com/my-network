import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useLayoutEffect, useRef, useState } from "react";
import { Link } from "wouter";
import type { Bilingual } from "../../../shared/bilingual.ts";
import type { ResearchVersion } from "../../../shared/research.ts";
import { ApiError, isErrorCode } from "../../data/client.ts";
import { errorText } from "../../data/errors.ts";
import { queryKeys } from "../../data/keys.ts";
import { researchApi, researchSettings } from "../../data/research.ts";
import { useSubmission } from "../../data/submission.ts";
import { type TranslateFn, timestamp, useLanguage, useT } from "../../i18n/index.tsx";
import { useFocusOnChange } from "../../ui/focus.ts";
import {
	Badge,
	Button,
	Card,
	Checkbox,
	SectionHeader,
	TextArea,
	useToast,
} from "../../ui/index.ts";
import { QueryError, useOnline, useProvider } from "./shared.tsx";

const linkStyle = "inline-flex min-h-11 min-w-11 items-center text-brand-700 underline";
const historyKey = (id: string) => [...queryKeys.card(id), "research"] as const;

function failure(t: TranslateFn, { reason, limit }: ResearchVersion) {
	if (limit) return t(`errors.researchLimits.${limit}`);
	return errorText(t, {
		code: isErrorCode(reason) ? reason : "upstream_failed",
		reason,
		details: {},
	});
}

function announcement(t: TranslateFn, item: ResearchVersion) {
	if (item.status === "failed") return t("cards.research.failure", { reason: failure(t, item) });
	if (item.status === "empty") return t("cards.research.noResults");
	const count = item.findings.length;
	return count === 1 ? t("cards.research.completeOne") : t("cards.research.complete", { count });
}

function ResearchControls({
	cardId,
	running,
	latest,
}: {
	cardId: string;
	running: boolean;
	latest: ResearchVersion | undefined;
}) {
	const t = useT();
	const client = useQueryClient();
	// Mount after the first history read. Neither saved versions nor acceptance edits are new results.
	const [previous, setPrevious] = useState(latest?.id);
	const request = useSubmission({
		mutationFn: async () => {
			try {
				await researchApi.queue(cardId);
			} catch (error) {
				if (!(error instanceof ApiError && error.reason === "research_running")) throw error;
			}
			// Keep polling even if the first read after the POST fails or the card event is missed.
			const queryKey = historyKey(cardId);
			client.setQueryData<Awaited<ReturnType<typeof researchApi.list>>>(
				queryKey,
				(data) => data && { ...data, running: true },
			);
			await client.invalidateQueries({ queryKey });
		},
	});
	const busy = request.isPending || running;
	return (
		<>
			<RequestResearch
				busy={busy}
				submit={() => {
					setPrevious(latest?.id);
					request.mutate();
				}}
			/>
			<p
				role="status"
				aria-live="polite"
				aria-atomic="true"
				className={busy ? undefined : "sr-only"}
			>
				{busy
					? t("errors.research.research_running")
					: latest &&
						latest.id !== previous && <span key={latest.id}>{announcement(t, latest)}</span>}
			</p>
			{request.error && (
				<p role="alert" className="text-danger-700">
					{errorText(t, request.error)}
				</p>
			)}
		</>
	);
}

function RequestResearch({ busy, submit }: { busy: boolean; submit: () => void }) {
	const t = useT();
	const online = useOnline();
	const consent = useQuery(researchSettings);
	const { data: provider } = useProvider();
	if (!consent.data || consent.error) return <QueryError query={consent} />;
	if (!consent.data.research.enabled)
		return (
			<p>
				{t("errors.research.research_off")}{" "}
				<Link className={linkStyle} href="/settings?section=ai&panel=research">
					{t("nav.settings")}
				</Link>
			</p>
		);
	if (provider === undefined) return null;
	if (provider === null)
		return (
			<Link className={linkStyle} href="/settings?section=ai">
				{t("overview.askSetup")}
			</Link>
		);
	if (provider !== "anthropic" && provider !== "openai")
		return <p>{t("errors.research.research_unsupported")}</p>;
	return (
		<Button variant="secondary" disabled={!online || busy} onClick={submit}>
			{t("cards.research.request")}
		</Button>
	);
}

function scripts({ local, latin }: Bilingual) {
	return [local, latin].filter(Boolean).join(" / ") || "—";
}

function SentQuery({ query }: Pick<ResearchVersion, "query">) {
	const t = useT();
	return (
		<div className="rounded-xl bg-surface-subtle p-3 text-sm whitespace-pre-wrap">
			<h3 className="font-semibold">{t("cards.research.sent")}</h3>
			{query ? (
				<dl className="grid grid-cols-[minmax(0,1fr)_minmax(0,2fr)] gap-2 mt-2">
					<dt>{t("people.name")}</dt>
					<dd>{scripts(query.name)}</dd>
					<dt>{t("people.organization")}</dt>
					<dd>{scripts(query.organization)}</dd>
					<dt>{t("cards.research.titles")}</dt>
					<dd>{query.titles.map(scripts).join("\n") || "—"}</dd>
				</dl>
			) : (
				t("cards.research.none")
			)}
		</div>
	);
}

function CopyFinding({ text, sources }: ResearchVersion["findings"][number]) {
	const t = useT();
	const toast = useToast();
	const [manual, setManual] = useState(false);
	const selection = useRef<HTMLTextAreaElement>(null);
	useLayoutEffect(() => {
		if (manual) selection.current?.select();
	}, [manual]);
	const value = [text, ...sources.map(({ url }) => url)].join("\n");
	const label = t("cards.research.copy");
	async function copy() {
		try {
			await navigator.clipboard.writeText(value);
			setManual(false);
			toast.success((tr) => tr("admin.copied"));
		} catch {
			selection.current?.select();
			setManual(true);
			toast.info((tr) => tr("admin.manualCopy"));
		}
	}
	return (
		<>
			<Button variant="secondary" onClick={copy}>
				{label}
			</Button>
			{manual && <TextArea label={label} readOnly value={value} ref={selection} />}
		</>
	);
}

function Findings({ item }: { item: ResearchVersion }) {
	const t = useT();
	const client = useQueryClient();
	const online = useOnline();
	const [selected, setSelected] = useState<number[]>([]);
	const message = useRef<HTMLParagraphElement>(null);
	const accept = useSubmission({
		mutationFn: (indexes: number[]) => researchApi.accept(item.cardId, item.id, indexes),
		onSuccess: ({ personId }) => {
			setSelected([]);
			void client.invalidateQueries({ queryKey: queryKeys.person(personId) });
			return client.invalidateQueries({ queryKey: historyKey(item.cardId) });
		},
	});
	useFocusOnChange(accept.data ?? accept.error, () => message.current);
	const indexes = selected.filter((index) => !item.accepted?.includes(index));
	return (
		<>
			<ul className="divide-y divide-hairline">
				{item.findings.map(({ text, sources }, index) => {
					const added = item.accepted?.includes(index);
					const fact = <span className="whitespace-pre-wrap">{text}</span>;
					return (
						// biome-ignore lint/suspicious/noArrayIndexKey: A finding's index is its stable API identifier.
						<li key={index} className="py-2">
							{item.sameContact && !added ? (
								<Checkbox
									label={fact}
									checked={indexes.includes(index)}
									disabled={accept.isPending}
									onCheckedChange={(checked) => {
										accept.reset();
										setSelected(checked ? [...indexes, index] : indexes.filter((i) => i !== index));
									}}
								/>
							) : (
								<p>
									{fact} {added && <Badge tone="brand">{t("cards.research.added")}</Badge>}
								</p>
							)}
							<div className="flex flex-wrap gap-x-3 text-sm">
								{sources.map(({ url, title }) => (
									<a
										key={url}
										href={url}
										target="_blank"
										rel="noopener noreferrer"
										className={linkStyle}
									>
										{title.trim() || new URL(url).hostname}
									</a>
								))}
							</div>
							{added && <CopyFinding text={text} sources={sources} />}
						</li>
					);
				})}
			</ul>
			{item.sameContact && (
				<Button
					loading={accept.isPending}
					disabled={!online || !indexes.length}
					onClick={() => accept.mutate(indexes)}
				>
					{t("cards.research.add")}
				</Button>
			)}
			{(accept.error || accept.data) && (
				<p
					tabIndex={-1}
					ref={message}
					aria-live="polite"
					className={accept.error ? "text-danger-700" : "text-brand-700"}
				>
					{accept.error ? errorText(t, accept.error) : t("cards.research.success")}
				</p>
			)}
		</>
	);
}

function Version({ item, newest }: { item: ResearchVersion; newest: boolean }) {
	const t = useT();
	const { language } = useLanguage();
	const { status } = item;
	return (
		<details open={newest} className="border-t border-hairline">
			<summary className="min-h-11 cursor-pointer py-3 text-sm font-medium">
				<time dateTime={item.createdAt}>{timestamp(item.createdAt, language)}</time>
				{" · "}
				{t(`admin.providers.${item.provider}`)} · {item.model} · {t(`cards.research.${status}`)}
			</summary>
			<div className="grid grid-cols-1 gap-3 pb-3">
				<SentQuery query={item.query} />
				{!item.sameContact && <p>{t("cards.research.other")}</p>}
				{status === "done" && <Findings item={item} />}
				{status === "empty" && <p>{t("cards.research.noResults")}</p>}
				{status === "failed" && <p className="text-danger-700">{failure(t, item)}</p>}
			</div>
		</details>
	);
}

export function PublicBackground({ cardId }: { cardId: string }) {
	const t = useT();
	const history = useQuery({
		queryKey: historyKey(cardId),
		queryFn: () => researchApi.list(cardId),
		staleTime: 0,
		refetchInterval: (query) => (query.state.data?.running ? 1000 : false),
	});
	const title = t("cards.research.title");
	return (
		<Card as="section" aria-label={title} className="grid grid-cols-1 gap-2">
			<SectionHeader title={title} />
			<QueryError query={history} />
			{history.data && (
				<ResearchControls
					key={cardId}
					cardId={cardId}
					running={!!history.data.running}
					latest={history.data.items[0]}
				/>
			)}
			{history.data?.items.map((item, i) => (
				<Version key={item.id} item={item} newest={i === 0} />
			))}
		</Card>
	);
}
