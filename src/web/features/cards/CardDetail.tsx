import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronRight } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Link, useLocation } from "wouter";
import { blobUrl, type CardDetail } from "../../../shared/api.ts";
import { isEmptyBilingual, joinBilingual } from "../../../shared/bilingual.ts";
import { type Relationship, relationshipSchema } from "../../../shared/confirm.ts";
import type { CardDraft } from "../../../shared/extraction.ts";
import { parseFailure } from "../../../shared/failure.ts";
import { usePageHeader } from "../../app/PageHeader.tsx";
import type { RoutePageProps } from "../../app/routes.tsx";
import { cardsApi } from "../../data/cards.ts";
import { ApiError } from "../../data/client.ts";
import { queryKeys } from "../../data/keys.ts";
import { useT } from "../../i18n/index.tsx";
import {
	Avatar,
	Badge,
	BilingualText,
	Button,
	Card,
	Checkbox,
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
import {
	ManualNote,
	QueryError,
	RelationshipFields,
	useInvalidate,
	useOnline,
	useProvider,
} from "./shared.tsx";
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
			{query.data && <Review key={id} card={query.data} />}
		</>
	);
}

interface Edit<T> {
	base: CardDetail;
	value: T;
}

function Review({ card }: { card: CardDetail }) {
	const t = useT();
	const [, go] = useLocation();
	const online = useOnline();
	const provider = useProvider();
	const client = useQueryClient();
	const invalidate = useInvalidate();
	const toast = useToast();
	const ask = useConfirm();
	const [draft, setDraft] = useState<Edit<CardDraft>>();
	const [relationship, setRelationship] = useState<Edit<Relationship>>();
	const [replace, setReplace] = useState(false);
	const [remove, setRemove] = useState(false);
	const [leave, setLeave] = useState("");
	const [confirming, setConfirming] = useState(false);
	const bypass = useRef(false);
	const dirty = !!draft || !!relationship;
	const { id, status } = card;
	const values = relationship?.value ?? card.relationship;
	const data = draft?.value ?? card.draft;
	const valid = relationshipSchema.safeParse(values).success;
	const operation = useMutation({
		mutationFn: (work: () => Promise<void>) => work(),
		onSuccess: invalidate,
		onError: (error) =>
			toast.error(
				error instanceof ApiError && error.code === "conflict"
					? t("cards.conflict")
					: error.message,
			),
	});
	const busy = operation.isPending || confirming;
	const blocked = busy || !online;
	const changed = (latest: CardDetail) =>
		!!(
			(draft && editChanged(draft.base, latest, "draft", draft.value)) ||
			(relationship && editChanged(relationship.base, latest, "relationship", relationship.value))
		);
	const conflict =
		changed(card) || (operation.error instanceof ApiError && operation.error.status === 409);
	const warn =
		provider.data && status === "draft"
			? t("cards.bill", { provider: provider.data, count: 1 })
			: "";
	const pictureHint = [t("cards.pictureHint"), warn].join(" ");
	const previewValid = canPreview(data);
	const canEdit = status === "draft";

	function navigate(path: string) {
		bypass.current = true;
		go(path);
	}
	useEffect(() => {
		if (!dirty && !busy) return;
		// Wouter announces history changes synchronously. Keep the editor mounted until the
		// owner saves or explicitly discards the working copy, including on browser Back.
		const current = location.pathname + location.search;
		const guard = (event: Event) => {
			const target = location.pathname + location.search;
			if (bypass.current || current === target || target === "/login" || target === "/setup")
				return;
			event.stopImmediatePropagation();
			history.replaceState(null, "", current);
			if (!busy) setLeave(target);
		};
		const unload = (event: BeforeUnloadEvent) => {
			if (!bypass.current) {
				event.preventDefault();
				event.returnValue = true;
			}
		};
		window.addEventListener("beforeunload", unload);
		window.addEventListener("popstate", guard, true);
		window.addEventListener("pushState", guard, true);
		return () => {
			window.removeEventListener("beforeunload", unload);
			window.removeEventListener("popstate", guard, true);
			window.removeEventListener("pushState", guard, true);
		};
	}, [dirty, busy]);

	async function checkLatest() {
		const latest = await cardsApi.get(id);
		if (
			changed(latest) ||
			latest.status !== status ||
			latest.imageRev !== card.imageRev ||
			(!draft && editChanged(card, latest, "draft")) ||
			(!relationship && editChanged(card, latest, "relationship"))
		) {
			client.setQueryData(queryKeys.card(id), latest);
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
	async function save() {
		if (draft) {
			update(await cardsApi.save(id, draft.value, draft.base.draft));
			setDraft(undefined);
		}
		await saveRelationship();
		toast.success(t("capture.saved"));
	}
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
	const quota = parseFailure(card.extractionError)?.code === "quota_exceeded";
	const saveButton = (
		<Button
			fullWidth
			disabled={!!draftReason}
			loading={operation.isPending}
			onClick={() => operation.mutate(save)}
		>
			{t("cards.save")}
		</Button>
	);
	return (
		<div className="grid items-start gap-4 lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)] wrap-anywhere">
			<div className="min-w-0 grid gap-4 lg:sticky lg:top-20 lg:max-h-[calc(100dvh-6rem)] lg:overflow-y-auto lg:pr-1">
				<Pictures
					card={card}
					run={run}
					disabled={blocked || provider.isPending || provider.isError}
					warning={pictureHint}
				/>
				<div className="flex flex-wrap items-center gap-2 text-sm" aria-live="polite">
					<Badge tone={card.processStatus === "failed" ? "danger" : "neutral"}>
						{t(`cards.process.${card.processStatus}`)}
					</Badge>
					<Badge tone={card.extractionStatus === "failed" ? "danger" : "brand"}>
						{t(`cards.extraction.${card.extractionStatus}`)}
					</Badge>
				</div>
				{card.processError && (
					<ErrorState compact title={t("cards.process.failed")} description={card.processError} />
				)}
				{card.extractionError && (
					<ErrorState
						compact
						title={quota ? t("admin.quotaReached") : t("cards.extraction.failed")}
						description={quota ? t("admin.quotaDraft") : card.extractionError}
					/>
				)}
				{canEdit && (
					<Match
						card={card}
						draft={data}
						relationship={values}
						disabled={blocked || conflict || !valid || !previewValid}
						beforeConfirm={checkLatest}
						setConfirming={setConfirming}
						done={(personId) => {
							invalidate();
							toast.success(t("cards.confirmed"));
							navigate(`/people/${personId}`);
						}}
					/>
				)}
				<QueryError query={provider} />
				{canEdit && provider.data === null && <ManualNote />}
				{canEdit && (
					<div className="space-y-2">
						{provider.data && (
							<>
								<Checkbox
									label={t("cards.replaceDraft")}
									checked={replace}
									onCheckedChange={setReplace}
								/>
								<Button
									fullWidth
									variant="secondary"
									disabled={blocked || dirty}
									onClick={async () => {
										if (
											await ask({
												title: t("cards.reprocess"),
												description: [
													warn,
													replace ? t("cards.replaceDraft") : t("cards.keep"),
												].join(" "),
												tone: replace ? "danger" : "primary",
											})
										) {
											if (await run(() => cardsApi.reprocess(id, replace))) setReplace(false);
										}
									}}
								>
									{t("cards.reprocess")}
								</Button>
							</>
						)}
						<Button
							fullWidth
							variant="ghost"
							disabled={blocked}
							onClick={async () => {
								if (
									await ask({
										title: t("cards.reset"),
										description: t("cards.resetHint"),
										tone: "danger",
									})
								) {
									if (await run(() => cardsApi.reset(id))) setDraft(undefined);
								}
							}}
						>
							{t("cards.reset")}
						</Button>
					</div>
				)}
			</div>
			<div className="min-w-0 grid gap-4">
				{operation.error && (
					<ErrorState compact title={t("cards.saveFailed")} description={operation.error.message} />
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
									operation.mutate(async () => {
										update(await cardsApi.get(id));
										setDraft(undefined);
										setRelationship(undefined);
									});
								}
							}}
						>
							{t("cards.reload")}
						</Button>
					</Card>
				)}
				{card.personId && (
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
				)}
				{(canEdit || draft) && (
					<fieldset className="min-w-0 grid gap-3" disabled={busy}>
						<SectionHeader title={t("cards.editor")} count={data.uncertain.length} />
						<DraftEditor
							draft={data}
							onChange={(value) => setDraft({ base: draft?.base ?? card, value })}
						/>
						{saveButton}
						{draftReason && <p className="text-center text-sm text-ink-secondary">{draftReason}</p>}
					</fieldset>
				)}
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
				{canEdit && !previewValid && (
					<p role="alert" className="text-danger-700">
						{t("cards.reviewErrors")}
					</p>
				)}
				<Card className="grid gap-2">
					{status === "confirmed" && (
						<div className="grid gap-1 border-b border-hairline pb-4 mb-2">
							<Checkbox
								label={t("cards.removeAdded")}
								checked={remove}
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
									navigate("/cards");
								});
						}}
					>
						{t("cards.delete")}
					</Button>
				</Card>
			</div>
			<Dialog open={!!leave} title={t("cards.leave")} onClose={() => setLeave("")}>
				<div className="grid gap-2">
					<Button
						disabled={blocked || !valid || conflict}
						onClick={() => {
							setLeave("");
							operation.mutate(async () => {
								await save();
								navigate(leave);
							});
						}}
					>
						{t("cards.saveLeave")}
					</Button>
					<Button variant="danger" disabled={busy} onClick={() => navigate(leave)}>
						{t("cards.dropLeave")}
					</Button>
				</div>
			</Dialog>
		</div>
	);
}
