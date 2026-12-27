import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ClipboardCheck, UsersRound } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Link, useLocation, useSearch } from "wouter";
import { blobUrl, type DuplicateScan } from "../../../shared/api.ts";
import { isEmptyBilingual, joinBilingual } from "../../../shared/bilingual.ts";
import { HISTORY_DECISIONS } from "../../../shared/extraction.ts";
import type { GoogleValues } from "../../../shared/google.ts";
import { previewMergeLimit } from "../../../shared/merge-preview.ts";
import type { Contact, ReviewItem } from "../../../shared/model.ts";
import {
	type DuplicatePersonPayload,
	type FaceMatchPayload,
	reviewPayloadSchemas,
	type TagSuggestionPayload,
	type TitleHistoryPayload,
} from "../../../shared/review.ts";
import type { ReviewAnswer, ReviewList } from "../../../shared/review-answer.ts";
import { isGoogleReview, REVIEW_KINDS } from "../../../shared/vocab.ts";
import { usePageHeader } from "../../app/PageHeader.tsx";
import { errorText, googleMessages, mergeLimitMessage } from "../../data/errors.ts";
import { queryKeys } from "../../data/keys.ts";
import { overviewApi, useChange, usePerson, useReview, useSettings } from "../../data/overview.ts";
import { peopleApi } from "../../data/people.ts";
import { useSubmission } from "../../data/submission.ts";
import { formatDate, useLanguage, useT } from "../../i18n/index.tsx";
import {
	Avatar,
	Badge,
	BilingualText,
	Button,
	Card,
	Checkbox,
	EmptyState,
	SectionHeader,
	Select,
	useConfirm,
	useToast,
} from "../../ui/index.ts";
import { PersonMergePreview, ReviewRoles } from "../people/MergeRole.tsx";
import { laterRoleMergeLink, personUndoMessage } from "../people/Undo.tsx";
import { Corrections } from "./Corrections.tsx";
import { GoogleUpdate } from "./GoogleUpdate.tsx";
import { googleValue } from "./google.ts";
import { answerSubject, byCategory, scanMessage } from "./logic.ts";
import { ReviewNotices, useReviewNotice } from "./ReviewNotices.tsx";
import { linkStyle, More, PersonLink, Problem, Status, useOnline } from "./Shared.tsx";

type Answer = (value: ReviewAnswer) => void;

function Contacts({ items }: { items: Contact[] }) {
	const t = useT();
	return items.map((item) => (
		<p className="mt-1 text-sm text-ink-secondary" key={item.id}>
			{[item.label, item.value, item.valueLatin, item.extension].filter(Boolean).join(" · ")}{" "}
			{item.status === "retired" && <Badge>{t("people.retired")}</Badge>}
		</p>
	));
}

function Comparison({ id, person }: { id: string; person: ReturnType<typeof usePerson> }) {
	const t = useT();

	const data = person.data;
	return (
		<div className="min-w-0 rounded-xl bg-surface-subtle p-3">
			<Status query={person} />
			{data && (
				<>
					<PersonLink person={data} stack />
					{data.id !== id && <p className="text-sm">{t("overview.reviewMoved")}</p>}
					<Contacts items={data.contacts} />
					{!data.identities.length && !data.contacts.length && (
						<p className="text-sm text-ink-secondary">{t("overview.emptyRecord")}</p>
					)}
					{data.identities.map((role, i) => (
						<div key={role.id} className="mt-2 border-t border-hairline pt-2">
							{t("people.role", { n: i + 1 })}{" "}
							{!role.isCurrent && <Badge>{t("overview.past")}</Badge>}
							{role.organization && <BilingualText size="sm" value={role.organization.name} />}
							<BilingualText size="sm" value={role.department} />
							{role.titles.map((title) => (
								<p className="text-sm" key={title.id}>
									{joinBilingual(title.title)} {!title.isCurrent && t("overview.past")}
								</p>
							))}
							<Contacts items={role.contacts} />
						</div>
					))}
				</>
			)}
		</div>
	);
}

function Similarity({ score }: { score: number }) {
	const t = useT();
	const settings = useSettings();
	return (
		<>
			<Status query={settings} />
			{settings.data && (
				<Badge tone="brand" className="whitespace-normal!">
					{t(score >= settings.data.face.strongThreshold ? "cards.likely" : "cards.possible")}
				</Badge>
			)}
		</>
	);
}

function Duplicate({
	payload,
	page,
	answer,
	cardId,
}: {
	payload: DuplicatePersonPayload;
	page: ReviewList;
	answer: Answer;
	cardId: string | null;
}) {
	const t = useT();

	if (payload.scope === "card")
		return (
			<>
				{payload.candidates.map((candidate) => {
					const person = page.people[candidate.personId];
					return (
						person && (
							<PersonLink key={person.id} person={person}>
								<span className="flex flex-wrap gap-2 items-center">
									<span>
										{candidate.reasons.map((reason) => t(`cards.match.${reason}`)).join(" · ")}
									</span>
									{candidate.faceSimilarity !== null && (
										<Similarity score={candidate.faceSimilarity} />
									)}
								</span>
							</PersonLink>
						)
					);
				})}
				{cardId && (
					<Link
						className="flex min-h-11 items-center justify-center rounded-xl bg-brand-700 px-4 py-2 text-center font-medium text-white hover:bg-brand-900"
						href={`/cards/${cardId}`}
					>
						{t("overview.pickCard")}
					</Link>
				)}
			</>
		);
	return <Pair key={payload.personIds.join("-")} payload={payload} page={page} answer={answer} />;
}
function Pair({
	payload,
	page,
	answer,
}: {
	payload: Extract<DuplicatePersonPayload, { scope: "pair" }>;
	page: ReviewList;
	answer: Answer;
}) {
	const t = useT();
	const confirm = useConfirm();
	const [keep, choose] = useState(payload.personIds[0]);
	const people = [usePerson(payload.personIds[0]), usePerson(payload.personIds[1])] as const;
	const kept = people[keep === payload.personIds[0] ? 0 : 1].data;
	const incoming = people[keep === payload.personIds[0] ? 1 : 0].data;
	const limit = kept && incoming && previewMergeLimit(kept, incoming);
	const name = (id: string) => {
		const person = page.people[id];
		return (person && (joinBilingual(person.name) || person.nickname)) || t("overview.unnamed");
	};
	return (
		<>
			<div className="flex flex-wrap gap-2">
				{payload.reasons.map((reason) => (
					<Badge key={reason}>{t(`cards.match.${reason}`)}</Badge>
				))}
				{payload.faceSimilarity !== null && <Similarity score={payload.faceSimilarity} />}
			</div>
			<div className="grid grid-cols-2 gap-2">
				{([0, 1] as const).map((i) => {
					const id = payload.personIds[i];
					return (
						<div key={id} className="min-w-0">
							<label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm">
								<input
									className="size-5 shrink-0"
									aria-label={`${t("overview.keep")} ${i + 1} · ${name(id)}`}
									name={payload.personIds.join("-")}
									type="radio"
									checked={keep === id}
									onChange={() => choose(id)}
								/>
								{t("overview.keep")} {i + 1}
							</label>
							<Comparison id={id} person={people[i]} />
						</div>
					);
				})}
			</div>
			{kept && incoming && <PersonMergePreview kept={kept} incoming={incoming} />}
			{limit && (
				<p role="alert" className="text-danger-700">
					{mergeLimitMessage(t, limit)}
				</p>
			)}
			<div className="grid grid-cols-2 gap-2">
				<Button
					disabled={
						!!limit ||
						payload.personIds.some(
							(id, index) =>
								!page.people[id] ||
								page.people[id]?.status === "merged" ||
								people[index]?.data?.id !== id,
						)
					}
					onClick={async () => {
						if (
							await confirm({
								title: t("overview.merge"),
								description: (
									<span className="wrap-anywhere">
										{t("overview.mergeHelp", { name: name(keep) })}
									</span>
								),
								confirmLabel: t("overview.merge"),
							})
						)
							answer({ action: "merge", keepPersonId: keep });
					}}
				>
					{t("overview.merge")}
				</Button>
				<Button
					variant="secondary"
					onClick={async () => {
						if (
							await confirm({
								title: t("overview.different"),
								description: t("overview.confirmDifferent"),
							})
						)
							answer({ action: "different" });
					}}
				>
					{t("overview.different")}
				</Button>
			</div>
		</>
	);
}

function Faces({
	payload,
	page,
	answer,
}: {
	payload: FaceMatchPayload;
	page: ReviewList;
	answer: Answer;
}) {
	const t = useT();
	const confirm = useConfirm();
	const crop = page.faceCrops[payload.faceId];
	const reject = t(payload.candidates.length > 1 ? "overview.none" : "overview.no");
	const rejectButton = (
		<Button
			fullWidth
			variant="secondary"
			onClick={async () => {
				if (await confirm({ title: reject, description: t("overview.confirmReject") }))
					answer({ action: "reject_face" });
			}}
		>
			{reject}
		</Button>
	);
	const single = payload.candidates.length === 1;
	return (
		<>
			{payload.candidates.map((candidate) => {
				const person = page.people[candidate.personId];
				if (!person) return <p key={candidate.personId}>{t("overview.missing")}</p>;
				return (
					<div className="grid gap-3" key={person.id}>
						<div className="grid grid-cols-2 gap-2 text-center text-sm text-ink-secondary">
							<figure className="grid justify-items-center gap-1">
								<Avatar size={96} alt={t("overview.faceCrop")} src={crop && blobUrl(crop)} />
								<figcaption>{t("overview.faceCrop")}</figcaption>
							</figure>
							<figure className="grid justify-items-center gap-1">
								<Avatar
									size={96}
									name={person.name}
									src={person.avatarSha && blobUrl(person.avatarSha)}
								/>
								<figcaption>{t("people.currentAvatar")}</figcaption>
							</figure>
						</div>
						<Link
							href={`/people/${person.id}`}
							className="flex flex-wrap items-center justify-center gap-2 min-h-11 hover:underline"
						>
							{isEmptyBilingual(person.name) ? (
								person.nickname || t("people.unnamed")
							) : (
								<BilingualText value={person.name} />
							)}
							<Similarity score={candidate.similarity} />
						</Link>
						<div className={single ? "grid grid-cols-2 gap-2" : "grid"}>
							<Button
								onClick={async () => {
									if (
										await confirm({
											title: t("overview.faceAssign", {
												name: joinBilingual(person.name) || person.nickname,
											}),
											confirmLabel: t("overview.yes"),
										})
									)
										answer({ action: "assign_face", personId: person.id });
								}}
							>
								{t("overview.yes")}
							</Button>
							{single && rejectButton}
						</div>
					</div>
				);
			})}
			{!single && rejectButton}
		</>
	);
}

function Suggestions({ payload, answer }: { payload: TagSuggestionPayload; answer: Answer }) {
	const t = useT();
	const confirm = useConfirm();
	const [selected, set] = useState<string[]>([]);
	const key = (tag: TagSuggestionPayload["tags"][number]) =>
		JSON.stringify([tag.category, tag.name]);
	const tags = payload.tags.filter((tag) => selected.includes(key(tag)));
	return (
		<>
			{byCategory(payload.tags).map((group) => (
				<div key={group.category}>
					<SectionHeader title={t(`tagCategories.${group.category}`)} />
					{group.items.map((tag) => (
						<Checkbox
							className="mr-4"
							key={key(tag)}
							label={tag.name}
							checked={selected.includes(key(tag))}
							onCheckedChange={(checked) =>
								set(
									checked
										? [...selected, key(tag)]
										: selected.filter((value) => value !== key(tag)),
								)
							}
						/>
					))}
				</div>
			))}
			<p className="text-sm text-ink-secondary">
				{t("overview.selected", { count: tags.length })} {!tags.length && t("overview.selectTag")}{" "}
				{t(tags.length > 50 ? "overview.tooMany" : "overview.tagHint")}
			</p>
			<Button
				fullWidth
				disabled={!tags.length || tags.length > 50}
				onClick={async () => {
					if (
						tags.length === payload.tags.length ||
						(await confirm({ title: t("overview.accept"), description: t("overview.tagHint") }))
					)
						answer({ action: "accept_tags", tags });
				}}
			>
				{t("overview.accept")}
			</Button>
		</>
	);
}

function History({ payload, answer }: { payload: TitleHistoryPayload; answer: Answer }) {
	const t = useT();
	const { language } = useLanguage();
	const confirm = useConfirm();
	return (
		<>
			<BilingualText value={payload.organization} />
			<p className="text-sm text-ink-secondary">{t("overview.titleInfo")}</p>
			<div className="grid grid-cols-2 gap-2">
				{(["stored", "card"] as const).map((source) => {
					const stored = source === "stored";
					const date = stored ? payload.otherCardsLatestDate : payload.cardReceivedDate;
					return (
						<div key={source} className="space-y-2 rounded-xl bg-surface-subtle p-3">
							<SectionHeader title={t(stored ? "overview.stored" : "overview.printed")} />
							{date && <p className="text-sm">{formatDate(date, language)}</p>}
							{payload.department && <BilingualText value={payload.department[source]} />}
							{(stored ? payload.notOnCard : payload.added).map((title) => (
								<BilingualText key={title.id} value={title.title} />
							))}
						</div>
					);
				})}
			</div>
			<div className="flex flex-wrap gap-2">
				{HISTORY_DECISIONS.map((decision) => (
					<Button
						variant="secondary"
						key={decision}
						onClick={async () => {
							if (
								await confirm({
									title: t(`overview.history.${decision}`),
									description: t(`overview.explain.${decision}`),
								})
							)
								answer({ action: "title_history", decision });
						}}
					>
						{t(`overview.history.${decision}`)}
					</Button>
				))}
			</div>
		</>
	);
}

function GoogleFields({ values }: { values: GoogleValues }) {
	const t = useT();
	const { language } = useLanguage();
	return (
		<dl className="space-y-2 text-sm">
			{(
				[
					"name",
					"nickname",
					"organization",
					"phones",
					"emails",
					"addresses",
					"websites",
					"labels",
					"notes",
				] as const
			).map((key) => {
				const value = values[key];
				if (value === undefined) return null;
				return (
					<div key={key}>
						<dt className="font-semibold text-brand-700">{t(`overview.googleFields.${key}`)}</dt>
						<dd className="whitespace-pre-wrap break-words">
							{googleValue(value, language) || "—"}
						</dd>
					</div>
				);
			})}
		</dl>
	);
}

function GoogleMerged({
	item,
	page,
	answer,
}: {
	item: ReviewItem;
	page: ReviewList;
	answer: Answer;
}) {
	const t = useT();
	const confirm = useConfirm();
	const payload = reviewPayloadSchemas.google_merged.parse(item.payload);
	const person = item.personId ? page.people[item.personId] : null;
	const kept = person && (joinBilingual(person.name) || person.nickname);
	const choose = (decision: "delete" | "keep" | "later") =>
		answer({ action: "google_merged", decision, hash: payload.hash });
	return (
		<>
			<p>
				{t("overview.googleMerged", {
					merged: payload.mergedName || t("people.unnamed"),
					kept: kept || t("people.unnamed"),
				})}
			</p>
			<div className="min-w-0 rounded-xl bg-surface-subtle p-3">
				<strong>{t("overview.googleRemote")}</strong>
				<GoogleFields values={payload.google} />
			</div>
			<div className="flex flex-wrap gap-2">
				<Button
					variant="danger"
					onClick={async () => {
						if (
							await confirm({
								title: t("overview.googleDeleteExtra"),
								description: t("overview.googleConfirmExtra"),
								confirmLabel: t("overview.googleDeleteExtra"),
								tone: "danger",
							})
						)
							choose("delete");
					}}
				>
					{t("overview.googleDeleteExtra")}
				</Button>
				<Button variant="secondary" onClick={() => choose("keep")}>
					{t("overview.googleKeepExtra")}
				</Button>
				<Button variant="ghost" onClick={() => choose("later")}>
					{t("overview.googleLater")}
				</Button>
			</div>
			{payload.deferred && <p role="status">{t("overview.googleDeferred")}</p>}
		</>
	);
}

function GoogleConflict({ item, answer }: { item: ReviewItem; answer: Answer }) {
	const t = useT();
	const payload = reviewPayloadSchemas.google_conflict.parse(item.payload);

	const choose = (decision: "send_mine" | "keep_google" | "later") => {
		answer({ action: "google_conflict", decision, etag: payload.etag, hash: payload.hash });
	};
	return (
		<>
			<p>{t("overview.googleChoice")}</p>
			<div className="grid min-w-0 gap-3 sm:grid-cols-2">
				{(["mine", "google"] as const).map((side) => (
					<div className="min-w-0 rounded-xl bg-surface-subtle p-3" key={side}>
						<strong>{t(side === "mine" ? "overview.googleMine" : "overview.googleRemote")}</strong>
						<GoogleFields values={payload[side]} />
					</div>
				))}
			</div>
			<div className="flex flex-wrap gap-2">
				<Button onClick={() => choose("send_mine")}>{t("overview.sendMine")}</Button>
				<Button variant="secondary" onClick={() => choose("keep_google")}>
					{t("overview.keepGoogle")}
				</Button>
				<Button variant="ghost" onClick={() => choose("later")}>
					{t("overview.googleLater")}
				</Button>
			</div>
			{payload.deferred && <p role="status">{t("overview.googleDeferred")}</p>}
		</>
	);
}

function GoogleDeleted({
	item,
	page,
	answer,
}: {
	item: ReviewItem;
	page: ReviewList;
	answer: Answer;
}) {
	const t = useT();
	const { resourceName, mergedWith } = reviewPayloadSchemas.google_deleted.parse(item.payload);
	const other = mergedWith && page.people[mergedWith.personId];
	const choose = (decision: "stop" | "recreate") =>
		answer({ action: "google_deleted", resourceName, decision, mergedWith });
	return (
		<>
			<p className="wrap-anywhere">
				{mergedWith
					? t("overview.googleShared", {
							name: (other && (joinBilingual(other.name) || other.nickname)) || t("people.unnamed"),
						})
					: t("overview.googleDeleted")}
			</p>
			<div className="flex flex-wrap gap-2">
				<Button onClick={() => choose("stop")}>{t("overview.googleStop")}</Button>
				<Button variant="secondary" onClick={() => choose("recreate")}>
					{t("overview.googleRecreate")}
				</Button>
			</div>
		</>
	);
}

function RoleQuestion({ id, ids, answer }: { id: string; ids: [string, string]; answer: Answer }) {
	const person = usePerson(id);
	return person.data ? (
		<ReviewRoles person={person.data} ids={ids} separate={() => answer({ action: "dismiss" })} />
	) : (
		<Status query={person} />
	);
}

function Content({ item, page, answer }: { item: ReviewItem; page: ReviewList; answer: Answer }) {
	const t = useT();
	switch (item.kind) {
		case "google_merged":
			return <GoogleMerged item={item} page={page} answer={answer} />;
		case "google_deleted":
			return <GoogleDeleted item={item} page={page} answer={answer} />;
		case "google_update":
			return <GoogleUpdate item={item} answer={answer} />;
		case "google_conflict":
			return (
				<>
					<GoogleConflict item={item} answer={answer} />
					<GoogleUpdate item={item} answer={answer} />
				</>
			);
		case "field_uncertain":
			return (
				<Corrections
					cardId={item.cardId}
					fields={reviewPayloadSchemas.field_uncertain.parse(item.payload).fields}
					id={item.personId}
					checked={() => answer({ action: "checked" })}
				/>
			);
		case "duplicate_role":
			return item.personId ? (
				<RoleQuestion
					id={item.personId}
					ids={reviewPayloadSchemas.duplicate_role.parse(item.payload).identityIds}
					answer={answer}
				/>
			) : (
				<p>{t("overview.missing")}</p>
			);
		case "duplicate_person":
			return (
				<Duplicate
					payload={reviewPayloadSchemas.duplicate_person.parse(item.payload)}
					page={page}
					cardId={item.cardId}
					answer={answer}
				/>
			);
		case "face_match":
			return (
				<Faces
					payload={reviewPayloadSchemas.face_match.parse(item.payload)}
					page={page}
					answer={answer}
				/>
			);
		case "title_history":
			return (
				<History payload={reviewPayloadSchemas.title_history.parse(item.payload)} answer={answer} />
			);
		case "tag_suggestion":
			return (
				<Suggestions
					payload={reviewPayloadSchemas.tag_suggestion.parse(item.payload)}
					answer={answer}
				/>
			);
	}
}

function Question({
	item,
	page,
	position,
	reload,
	highlighted,
}: {
	item: ReviewItem;
	page: ReviewList;
	position: number;
	reload: () => void;
	/** The question a link pointed at (`/review?id=…`). */
	highlighted: boolean;
}) {
	const t = useT();
	const confirm = useConfirm();
	const toast = useToast();
	const online = useOnline();
	const fieldset = useRef<HTMLFieldSetElement>(null);
	useLayoutEffect(() => {
		if (position === 0 && !matchMedia("(prefers-reduced-motion: reduce)").matches)
			fieldset.current?.animate(
				[
					{ transform: "translateY(16px)", opacity: 0.6 },
					{ transform: "none", opacity: 1 },
				],
				{ duration: 200, easing: "ease-out" },
			);
	}, [position]);
	const undo = useChange(peopleApi.unmerge, (result) =>
		toast.success(personUndoMessage(t, result), { durationMs: 12000 }),
	);
	const change = useChange(
		(answer: ReviewAnswer) => overviewApi.answer(item.id, answer),
		(result, answer) => {
			if (answer.action !== "merge") return;
			const {
				mergedId: merged,
				keptId,
				item: { mergeId },
			} = result;
			if (merged && mergeId && keptId)
				toast.success(<Link href={`/people/${merged}`}>{t("overview.merged")}</Link>, {
					durationMs: 12000,
					action: {
						label: t("overview.undo"),
						onClick: () => {
							void undo
								.mutateAsync({ mergedId: merged, mergeId })
								.catch((error: Error) =>
									toast.error(laterRoleMergeLink(t, error, keptId) ?? errorText(t, error)),
								);
						},
					},
				});
		},
	);
	const remember = useReviewNotice();
	const messages = isGoogleReview(item.kind)
		? ({ ...googleMessages, conflict: "overview.googleStale" } as const)
		: undefined;
	function answer(value: ReviewAnswer) {
		remember(null);
		void change.mutateAsync(value).catch((error: Error) => {
			remember({ name: answerSubject(item, page.people), error, messages });
		});
	}
	const person = item.personId ? page.people[item.personId] : null;
	const thumb = item.cardId ? page.cardThumbs[item.cardId] : null;
	return (
		<Card
			as="article"
			id={`review-${item.id}`}
			className={highlighted ? "space-y-3 ring-2 ring-brand-500" : "space-y-3"}
			padding="sm"
			aria-current={highlighted ? "true" : undefined}
		>
			<h2 className="text-lg font-semibold">
				{item.kind === "duplicate_person"
					? t(item.payload.scope === "card" ? "overview.cardOwner" : "overview.duplicates")
					: item.kind === "google_deleted" && item.payload.mergedWith
						? t("overview.googleSharedTitle")
						: t(`overview.kind.${item.kind}`)}
			</h2>
			{person && item.kind !== "duplicate_person" && <PersonLink person={person} />}
			{item.cardId && (
				<Link className={`${linkStyle} max-w-full`} href={`/cards/${item.cardId}`}>
					{thumb ? (
						<img
							className="aspect-[1.75] w-full max-w-72 rounded-lg object-contain"
							loading="lazy"
							src={blobUrl(thumb)}
							alt={t("cards.cardAlt")}
						/>
					) : (
						t("nav.cardDetail")
					)}
				</Link>
			)}
			<Problem error={change.error} reload={reload} messages={messages} />
			<fieldset
				className="min-w-0 space-y-3"
				ref={fieldset}
				disabled={
					!online || change.isPending || (change.isSuccess && change.data.item.status !== "open")
				}
			>
				{reviewPayloadSchemas[item.kind].safeParse(item.payload).success ? (
					<Content item={item} page={page} answer={answer} />
				) : (
					<p>{t("overview.missing")}</p>
				)}
				{!isGoogleReview(item.kind) && (
					<Button
						variant="ghost"
						size="sm"
						onClick={async () => {
							if (
								await confirm({
									title: t("overview.dismiss"),
									description: t("overview.dismissHelp"),
								})
							)
								answer({ action: "dismiss" });
						}}
					>
						{t("overview.dismiss")}
					</Button>
				)}
			</fieldset>
		</Card>
	);
}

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
