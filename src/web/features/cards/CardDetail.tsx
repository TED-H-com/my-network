import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronRight } from "lucide-react";
import { useContext, useLayoutEffect, useRef, useState } from "react";
import { Link, useLocation } from "wouter";
import {
	blobUrl,
	type CardDetail,
	type ReadDestination,
	readDestinationSchema,
} from "../../../shared/api.ts";
import { isEmptyBilingual, joinBilingual } from "../../../shared/bilingual.ts";
import { type Relationship, relationshipSchema } from "../../../shared/confirm.ts";
import type { CardDraft } from "../../../shared/extraction.ts";
import { parseFailure } from "../../../shared/failure.ts";
import { NavigationGuard } from "../../app/NavigationGuard.tsx";
import { usePageHeader } from "../../app/PageHeader.tsx";
import type { RoutePageProps } from "../../app/routes.tsx";
import { cardsApi } from "../../data/cards.ts";
import { ApiError } from "../../data/client.ts";
import { errorText, storedErrorText } from "../../data/errors.ts";
import { queryKeys } from "../../data/keys.ts";
import { useSaveCompletion } from "../../data/saveCompletion.tsx";
import { useSubmission } from "../../data/submission.ts";
import { joinSentences, useT } from "../../i18n/index.tsx";
import {
	Avatar,
	Badge,
	BilingualText,
	Button,
	Card,
	Checkbox,
	ConfirmDialog,
	ConfirmProvider,
	Dialog,
	ErrorState,
	SectionHeader,
	Skeleton,
	useConfirm,
	useToast,
} from "../../ui/index.ts";
import { DraftEditor } from "./DraftEditor.tsx";
import { Match } from "./Match.tsx";
import { canPreview, editChanged } from "./model.ts";
import { Pictures } from "./Pictures.tsx";
import { ManualNote, QueryError, RelationshipFields, useInvalidate, useOnline } from "./shared.tsx";
import { UploadBridge, UploadStatus } from "./Uploads.tsx";

export default function CardDetailPage({ params }: RoutePageProps) {
	const id = params?.id ?? "";
	const t = useT();
	usePageHeader({ title: t("nav.cardDetail"), back: "/cards" });
	const query = useQuery({ queryKey: queryKeys.card(id), queryFn: () => cardsApi.get(id) });
	return (
		<>
			<UploadBridge />
			<UploadStatus />
			<QueryError query={query} />
			{query.isPending && <Skeleton variant="card" />}
			{/* A pending confirmation belongs to this card and must close when we leave it. */}
			{query.data && (
				<ConfirmProvider key={id}>
					<Review card={query.data} />
				</ConfirmProvider>
			)}
		</>
	);
}

interface Edit<T> {
	base: CardDetail;
	value: T;
}

interface LeaveTarget {
	path: string;
	delta: number;
}

function useReviewNavigation(dirty: boolean, busy: boolean) {
	const [, go] = useLocation();
	const guard = useContext(NavigationGuard);
	const [leave, setLeave] = useState<LeaveTarget | null>(null);
	const bypass = useRef(false);
	function navigate(path: string, delta = 0) {
		bypass.current = true;
		if (delta) history.go(delta);
		else go(path);
	}
	useLayoutEffect(() => {
		if (!guard || (!dirty && !busy)) return;
		const current = location.pathname + location.search;
		let entry = window.navigation?.currentEntry;
		let returning: LeaveTarget | null = null;
		guard.current = (event) => {
			const target = location.pathname + location.search;
			if (bypass.current || target === "/login" || target === "/setup") return;
			if (current === target) {
				entry = window.navigation?.currentEntry;
				if (returning && !busy) setLeave(returning);
				returning = null;
				return;
			}
			event.stopImmediatePropagation();
			// Undo a traversal before showing the prompt. Replacing the destination
			// with this card would consume Back and leave Forward pointing at itself.
			const next = window.navigation?.currentEntry;
			if (event.type === "popstate" && entry && next && entry.index !== next.index) {
				const delta = next.index - entry.index;
				returning = { path: target, delta };
				history.go(-delta);
				return;
			}
			// In-app pushes and browsers without history indices.
			history.replaceState(null, "", current);
			entry = window.navigation?.currentEntry;
			if (!busy) setLeave({ path: target, delta: 0 });
		};
		const unload = (event: BeforeUnloadEvent) => {
			if (!bypass.current) {
				event.preventDefault();
				event.returnValue = true;
			}
		};
		window.addEventListener("beforeunload", unload);
		return () => {
			window.removeEventListener("beforeunload", unload);
			guard.current = null;
		};
	}, [guard, dirty, busy]);
	return { navigate, leave, setLeave };
}

/** Each working copy keeps the server version on which the first edit was made. */
function useCardEdits(card: CardDetail) {
	const finish = useSaveCompletion();
	const t = useT();
	const client = useQueryClient();
	const toast = useToast();
	const [draft, setDraft] = useState<Edit<CardDraft>>();
	const [relationship, setRelationship] = useState<Edit<Relationship>>();
	const dirty = !!draft || !!relationship;
	const { id, status } = card;
	const values = relationship?.value ?? card.relationship;
	const data = draft?.value ?? card.draft;
	const valid = relationshipSchema.safeParse(values).success;
	const changed = (latest: CardDetail) =>
		!!(
			(draft && editChanged(draft.base, latest, "draft", draft.value)) ||
			(relationship && editChanged(relationship.base, latest, "relationship", relationship.value))
		);
	async function checkLatest() {
		const latest = await cardsApi.get(id);
		if (
			changed(latest) ||
			latest.status !== status ||
			latest.imageRev !== card.imageRev ||
			(!draft && editChanged(card, latest, "draft")) ||
			(!relationship && editChanged(card, latest, "relationship"))
		) {
			update(latest);
			throw new ApiError("conflict", t("cards.conflict"), 409, { cardChanged: true });
		}
	}
	function update(next: CardDetail) {
		client.setQueryData(queryKeys.card(id), next);
	}
	async function saveRelationship() {
		if (!relationship) return;
		update(await cardsApi.relationship(id, relationship.value, relationship.base.relationship));
		setRelationship(undefined);
	}
	async function save(afterSave?: () => void) {
		if (draft) {
			update(await cardsApi.save(id, draft.value, draft.base.draft));
			setDraft(undefined);
		}
		await saveRelationship();
		finish(`/cards/${id}`, () => {
			toast.success(t("capture.saved"));
			afterSave?.();
		});
	}
	async function reload() {
		update(await cardsApi.get(id));
		setDraft(undefined);
		setRelationship(undefined);
	}
	return {
		draft,
		relationship,
		setDraft,
		setRelationship,
		dirty,
		values,
		data,
		valid,
		changed: changed(card),
		checkLatest,
		update,
		reload,
		saveRelationship,
		save,
		finish,
	};
}

/** All review actions share a single pending state and conflict notification. */
function useCardReview(card: CardDetail) {
	const t = useT();
	const online = useOnline();
	const invalidate = useInvalidate();
	const toast = useToast();
	const edits = useCardEdits(card);
	const { dirty, valid, draft, relationship, data, checkLatest, update } = edits;
	const [confirming, setConfirming] = useState(false);
	const operation = useSubmission({
		mutationFn: (work: () => Promise<void>) => work(),
		onSuccess: invalidate,
		onError: (error) => toast.error(errorText(t, error, { conflict: "cards.conflict" })),
	});
	const busy = operation.isPending || confirming;
	const blocked = busy || !online;
	const conflict =
		edits.changed || (operation.error instanceof ApiError && operation.error.code === "conflict");
	const navigation = useReviewNavigation(dirty, busy);
	async function run(action: () => Promise<CardDetail>) {
		try {
			await operation.mutateAsync(async () => {
				await checkLatest();
				update(await action());
			});
			return true;
		} catch {
			return false;
		}
	}
	const reason = !online
		? t("cards.offline")
		: busy
			? t("cards.saving")
			: conflict
				? t("cards.reload")
				: !valid
					? t("capture.dateError")
					: "";
	const draftReason = reason || (!dirty && t("cards.unchanged"));
	const relationshipReason = reason || (!relationship && t("cards.unchanged"));
	function confirmed(personId: string) {
		toast.success(t("cards.confirmed"));
		navigation.navigate(`/people/${personId}`);
	}
	return {
		card,
		edits,
		operation,
		navigation,
		run,
		busy,
		blocked,
		conflict,
		setConfirming,
		confirmed,
		draftReason,
		relationshipReason,
		canEdit: card.status === "draft",
		previewValid: canPreview(data),
		showDraft: card.status === "draft" || !!draft,
	};
}

type ReviewState = ReturnType<typeof useCardReview>;

function ProcessingStatus({ card }: { card: CardDetail }) {
	const t = useT();
	const quota = parseFailure(card.extractionError)?.code === "quota_exceeded";
	return (
		<>
			<div className="flex flex-wrap items-center gap-2 text-sm" aria-live="polite">
				<Badge tone={card.processStatus === "failed" ? "danger" : "neutral"}>
					{t(`cards.process.${card.processStatus}`)}
				</Badge>
				<Badge tone={card.extractionStatus === "failed" ? "danger" : "brand"}>
					{t(`cards.extraction.${card.extractionStatus}`)}
				</Badge>
				{card.hasImportDraft && <Badge>{t("cards.imported")}</Badge>}
			</div>
			{card.processError && (
				<ErrorState
					compact
					title={t("cards.process.failed")}
					description={storedErrorText(t, card.processError)}
				/>
			)}
			{card.extractionError && (
				<ErrorState
					compact
					title={quota ? t("admin.quotaReached") : t("cards.extraction.failed")}
					description={quota ? t("admin.quotaDraft") : storedErrorText(t, card.extractionError)}
				/>
			)}
		</>
	);
}

function useCardAi() {
	return useQuery({
		queryKey: [...queryKeys.settings, "card-provider"],
		queryFn: cardsApi.settings,
		select: (settings) => settings.ai,
	});
}

function DraftActions({
	review,
	ai,
	warn,
}: {
	review: ReviewState;
	ai: ReturnType<typeof useCardAi>;
	warn: string;
}) {
	const t = useT();
	const ask = useConfirm();
	const [reset, setReset] = useState<{
		title: string;
		description: string;
		to?: "reading";
	}>();
	const [replace, setReplace] = useState(false);
	const toast = useToast();
	const [pending, setPending] = useState<{
		destination: ReadDestination;
		base: CardDraft;
		replace: boolean;
		first: boolean;
		changed: boolean;
	}>();
	const destination = readDestinationSchema.safeParse({
		provider: ai.data?.provider,
		baseUrl: ai.data?.baseUrl,
	});
	const {
		card: { id },
		edits: { dirty, setDraft },
		run,
		blocked,
		canEdit,
	} = review;
	if (!canEdit) return null;
	const firstRead = review.card.extractionStatus === "not_requested";
	const readLabel = t(firstRead ? "cards.readWithAi" : "cards.reprocess");
	const resetLabel = t(review.card.hasImportDraft ? "cards.resetImport" : "cards.reset");
	const canReplace = review.card.hasImportDraft
		? !firstRead && review.card.draftSource === "owner"
		: true;
	const replacing = canReplace && replace;
	function submitRead() {
		if (!pending) return;
		review.operation.mutate(async () => {
			try {
				const card = await cardsApi.reprocess(
					id,
					pending.replace,
					pending.destination,
					pending.replace ? pending.base : undefined,
				);
				review.edits.update(card);
				setReplace(false);
			} catch (error) {
				if (error instanceof ApiError && error.reason === "destination_changed") {
					const latest = await ai.refetch();
					const current = readDestinationSchema.safeParse({
						provider: latest.data?.provider,
						baseUrl: latest.data?.baseUrl,
					});
					if (latest.isSuccess && current.success) {
						setPending({ ...pending, destination: current.data, changed: true });
						return;
					}
					toast.error(t("cards.destinationChanged"));
				} else if (error instanceof ApiError && error.reason === "draft_changed") {
					setPending(undefined);
					await review.edits.reload();
					toast.error(t("cards.conflict"));
				} else {
					setPending(undefined);
					throw error;
				}
			}
			setPending(undefined);
		});
	}
	const recipient =
		pending &&
		t(`admin.providers.${pending.destination.provider}`) +
			(pending.destination.baseUrl ? ` (${pending.destination.baseUrl})` : "");
	return (
		<div className="space-y-2">
			{pending && recipient && (
				<ConfirmDialog
					open
					title={readLabel}
					loading={review.busy}
					onCancel={() => setPending(undefined)}
					onConfirm={submitRead}
					tone={pending.replace ? "danger" : "primary"}
					description={
						<span className="break-all">
							{pending.changed && (
								<strong role="alert" className="block">
									{t("cards.destinationChanged")}
								</strong>
							)}
							{pending.first
								? t("cards.importWarning", { provider: recipient })
								: joinSentences(
										t("cards.bill", { provider: recipient, count: 1 }),
										t(pending.replace ? "cards.replacing" : "cards.keep"),
									)}
						</span>
					}
				/>
			)}
			{review.card.hasImportDraft && ai.data?.provider && !destination.success && (
				<p role="alert">{t("cards.invalidDestination")}</p>
			)}
			{ai.data?.provider && (
				<>
					{canReplace && (
						<Checkbox
							label={t("cards.replaceDraft")}
							checked={replace}
							disabled={blocked}
							onCheckedChange={setReplace}
						/>
					)}
					<Button
						fullWidth
						variant="secondary"
						disabled={blocked || dirty || (!!review.card.hasImportDraft && !destination.success)}
						onClick={async () => {
							if (review.card.hasImportDraft) {
								if (destination.success)
									setPending({
										destination: destination.data,
										base: review.card.draft,
										replace: replacing,
										first: firstRead,
										changed: false,
									});
								return;
							}
							if (
								await ask({
									title: readLabel,
									description: joinSentences(warn, t(replacing ? "cards.replacing" : "cards.keep")),
									tone: replacing ? "danger" : "primary",
								})
							) {
								if (await run(() => cardsApi.reprocess(id, replacing))) setReplace(false);
							}
						}}
					>
						{readLabel}
					</Button>
				</>
			)}
			{review.card.hasImportDraft && review.card.extraction && (
				<Button
					fullWidth
					variant="secondary"
					disabled={blocked}
					onClick={() =>
						setReset({
							title: t("cards.useReading"),
							description: t("cards.useReadingHint"),
							to: "reading",
						})
					}
				>
					{t("cards.useReading")}
				</Button>
			)}
			<Button
				fullWidth
				variant="ghost"
				disabled={blocked}
				onClick={() =>
					setReset({
						title: resetLabel,
						description: t(
							review.card.hasImportDraft ? "cards.resetImportHint" : "cards.resetHint",
						),
					})
				}
			>
				{resetLabel}
			</Button>
			{reset && (
				<ConfirmDialog
					open
					title={reset.title}
					description={reset.description}
					tone="danger"
					loading={review.busy}
					onCancel={() => setReset(undefined)}
					onConfirm={async () => {
						if (await run(() => cardsApi.reset(id, reset.to))) setDraft(undefined);
						setReset(undefined);
					}}
				/>
			)}
		</div>
	);
}

function ReviewPictures({ review }: { review: ReviewState }) {
	const t = useT();
	const ai = useCardAi();
	const provider = ai.data?.provider;
	const { card, run, blocked, canEdit, conflict, previewValid, setConfirming, confirmed } = review;
	const { data, values, valid, checkLatest } = review.edits;
	const warn =
		provider && card.status === "draft" ? t("cards.bill", { provider: provider, count: 1 }) : "";
	const firstRead = card.extractionStatus === "not_requested";
	const pictureHint = firstRead
		? t("cards.pictureHint")
		: joinSentences(t("cards.pictureHint"), warn);
	return (
		<div className="min-w-0 grid gap-4 lg:sticky lg:top-20 lg:max-h-[calc(100dvh-6rem)] lg:overflow-y-auto lg:pr-1">
			<Pictures
				card={card}
				run={run}
				busy={review.busy}
				disabled={blocked || ai.isPending || ai.isError}
				warning={pictureHint}
			/>
			<ProcessingStatus card={card} />
			{canEdit && (
				<Match
					card={card}
					draft={data}
					relationship={values}
					disabled={blocked || conflict || !valid || !previewValid}
					beforeConfirm={checkLatest}
					setConfirming={setConfirming}
					done={confirmed}
				/>
			)}
			<QueryError query={ai} />
			{canEdit && provider === null && <ManualNote />}
			<DraftActions review={review} ai={ai} warn={warn} />
		</div>
	);
}

function ReviewErrors({ review }: { review: ReviewState }) {
	const t = useT();
	const ask = useConfirm();
	const { operation, blocked, conflict, edits } = review;
	return (
		<>
			{operation.error &&
				!(operation.error instanceof ApiError && operation.error.code === "conflict") && (
					<ErrorState
						compact
						title={t("cards.saveFailed")}
						description={errorText(t, operation.error)}
					/>
				)}
			{conflict && (
				<Card className="space-y-3">
					<p role="alert">{t("cards.conflict")}</p>
					<Button
						disabled={blocked}
						onClick={async () => {
							if (
								await ask({
									title: t("cards.reload"),
									description: t("cards.reloadHint"),
									tone: "danger",
								})
							) {
								operation.mutate(edits.reload);
							}
						}}
					>
						{t("cards.reload")}
					</Button>
				</Card>
			)}
		</>
	);
}

function LinkedPerson({ card }: { card: CardDetail }) {
	const t = useT();
	return (
		<Link
			href={`/people/${card.personId}`}
			className="flex items-center gap-3 rounded-xl p-2 hover:bg-surface-subtle"
		>
			{card.person ? (
				<>
					<Avatar
						alt=""
						name={card.person.name}
						src={card.person.avatarSha && blobUrl(card.person.avatarSha)}
					/>
					{isEmptyBilingual(card.person.name) ? (
						card.person.nickname || t("cards.unnamed")
					) : (
						<BilingualText value={card.person.name} />
					)}
				</>
			) : (
				t("nav.personDetail")
			)}
			<ChevronRight className="ml-auto shrink-0 text-ink-secondary" aria-hidden="true" />
		</Link>
	);
}

function DraftPanel({ review }: { review: ReviewState }) {
	const t = useT();
	const { card, busy, operation, draftReason } = review;
	const { draft, data, setDraft, save } = review.edits;
	return (
		<fieldset className="min-w-0 grid gap-3" disabled={busy}>
			<SectionHeader title={t("cards.editor")} count={data.uncertain.length} />
			<DraftEditor
				draft={data}
				onChange={(value) => setDraft({ base: draft?.base ?? card, value })}
			/>
			<Button
				fullWidth
				disabled={!!draftReason}
				loading={operation.isPending}
				onClick={() => operation.mutate(save)}
			>
				{t("cards.save")}
			</Button>
			{draftReason && <p className="text-center text-sm text-ink-secondary">{draftReason}</p>}
		</fieldset>
	);
}

function RelationshipPanel({ review }: { review: ReviewState }) {
	const t = useT();
	const toast = useToast();
	const { card, busy, operation, relationshipReason } = review;
	const { relationship, values, setRelationship, saveRelationship } = review.edits;
	return (
		<Card className="space-y-3">
			<SectionHeader title={t("capture.relationship")} />
			<fieldset className="min-w-0" disabled={busy}>
				<RelationshipFields
					introducerLink={
						card.introducer && (
							<Link
								className="inline-flex items-center min-h-11 text-brand-700 underline"
								href={`/people/${card.introducer.id}`}
							>
								{t("cards.viewContact", {
									name:
										joinBilingual(card.introducer.name) ||
										card.introducer.nickname ||
										t("cards.unnamed"),
								})}
							</Link>
						)
					}
					value={values}
					onChange={(value) => setRelationship({ base: relationship?.base ?? card, value })}
				/>
			</fieldset>
			<Button
				fullWidth
				disabled={!!relationshipReason}
				onClick={() =>
					operation.mutate(async () => {
						await saveRelationship();
						toast.success(t("capture.saved"));
					})
				}
			>
				{t("cards.saveRelationship")}
			</Button>
			{relationshipReason && (
				<p className="text-center text-sm text-ink-secondary">{relationshipReason}</p>
			)}
		</Card>
	);
}

function CardActions({ review }: { review: ReviewState }) {
	const t = useT();
	const ask = useConfirm();
	const [remove, setRemove] = useState(false);
	const {
		card: { id, status },
		operation,
		run,
		blocked,
		navigation: { navigate },
		edits: { dirty, update, finish },
	} = review;
	return (
		<Card className="grid gap-2">
			{status === "confirmed" && (
				<div className="grid gap-1 border-b border-hairline pb-4 mb-2">
					<Checkbox
						label={t("cards.removeAdded")}
						checked={remove}
						disabled={blocked}
						onCheckedChange={setRemove}
					/>
					<Button
						variant="secondary"
						disabled={blocked || dirty}
						onClick={async () => {
							if (
								await ask({
									title: t("cards.detach"),
									description: remove ? t("cards.detachRemove") : t("cards.detachKeep"),
									tone: "danger",
								})
							)
								operation.mutate(async () => {
									await cardsApi.detach(id, remove);
									update(await cardsApi.get(id));
								});
						}}
					>
						{t("cards.detach")}
					</Button>
				</div>
			)}
			<Button
				variant="secondary"
				disabled={blocked || dirty}
				onClick={async () => {
					const restore = status === "archived";
					if (
						restore ||
						(await ask({ title: t("cards.archive"), description: t("cards.archiveHint") }))
					)
						await run(() => cardsApi.archive(id, restore));
				}}
			>
				{status === "archived" ? t("cards.restore") : t("cards.archive")}
			</Button>
			<Button
				variant="danger"
				disabled={blocked}
				onClick={async () => {
					if (
						await ask({
							title: t("cards.delete"),
							description: t("cards.deleteHint"),
							tone: "danger",
						})
					)
						operation.mutate(async () => {
							await cardsApi.delete(id);
							finish("/cards", () => navigate("/cards"));
						});
				}}
			>
				{t("cards.delete")}
			</Button>
		</Card>
	);
}

function LeaveDialog({ review }: { review: ReviewState }) {
	const t = useT();
	const { operation, busy, blocked, conflict, navigation, edits } = review;
	const { navigate, leave, setLeave } = navigation;
	const { valid, save } = edits;
	if (!leave) return null;
	return (
		<Dialog open title={t("cards.leave")} onClose={() => setLeave(null)}>
			<div className="grid gap-2">
				<Button
					disabled={blocked || !valid || conflict}
					onClick={() => {
						setLeave(null);
						operation.mutate(() => save(() => navigate(leave.path, leave.delta)));
					}}
				>
					{t("cards.saveLeave")}
				</Button>
				<Button variant="danger" disabled={busy} onClick={() => navigate(leave.path, leave.delta)}>
					{t("cards.dropLeave")}
				</Button>
			</div>
		</Dialog>
	);
}

function Review({ card }: { card: CardDetail }) {
	const t = useT();
	const review = useCardReview(card);
	const { showDraft, canEdit, previewValid } = review;
	return (
		<div className="grid items-start gap-4 lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)] wrap-anywhere">
			<ReviewPictures review={review} />
			<div className="min-w-0 grid gap-4">
				<ReviewErrors review={review} />
				{card.personId && <LinkedPerson card={card} />}
				{showDraft && <DraftPanel review={review} />}
				<RelationshipPanel review={review} />
				{canEdit && !previewValid && (
					<p role="alert" className="text-danger-700">
						{t("cards.reviewErrors")}
					</p>
				)}
				<CardActions review={review} />
			</div>
			<LeaveDialog review={review} />
		</div>
	);
}
