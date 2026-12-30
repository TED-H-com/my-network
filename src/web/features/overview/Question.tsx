import { useQueryClient } from "@tanstack/react-query";
import { useLayoutEffect, useRef, useState } from "react";
import { Link } from "wouter";
import { blobUrl } from "../../../shared/api.ts";
import { joinBilingual } from "../../../shared/bilingual.ts";
import { HISTORY_DECISIONS } from "../../../shared/extraction.ts";
import type { ReviewItem } from "../../../shared/model.ts";
import {
	reviewPayloadSchemas,
	type TagSuggestionPayload,
	type TitleHistoryPayload,
} from "../../../shared/review.ts";
import type { ReviewAnswer, ReviewList } from "../../../shared/review-answer.ts";
import { isGoogleReview } from "../../../shared/vocab.ts";
import { ApiError } from "../../data/client.ts";
import { errorText, googleMessages } from "../../data/errors.ts";
import { queryKeys } from "../../data/keys.ts";
import { overviewApi, useChange, usePerson } from "../../data/overview.ts";
import { peopleApi } from "../../data/people.ts";
import { formatDate, joinSentences, useLanguage, useT } from "../../i18n/index.tsx";
import {
	BilingualText,
	Button,
	Card,
	Checkbox,
	SectionHeader,
	useConfirm,
	useToast,
} from "../../ui/index.ts";
import { ReviewRoles } from "../people/MergeRole.tsx";
import { laterRoleMergeLink, personUndoMessage } from "../people/Undo.tsx";
import { type Answer, refreshPair } from "./answer.ts";
import { Corrections } from "./Corrections.tsx";
import { GoogleConflict, GoogleDeleted, GoogleMerged, GoogleReplace } from "./GoogleQuestions.tsx";
import { GoogleUpdate } from "./GoogleUpdate.tsx";
import { answerSubject, byCategory } from "./logic.ts";
import { Duplicate, Faces } from "./MatchQuestions.tsx";
import { useReviewNotice } from "./ReviewNotices.tsx";
import { DismissQuestion, linkStyle, PersonLink, Problem, Status, useOnline } from "./Shared.tsx";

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
				{joinSentences(
					t("overview.selected", { count: tags.length }),
					!tags.length && t("overview.selectTag"),
					t(tags.length > 50 ? "overview.tooMany" : "overview.tagHint"),
				)}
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
							{(stored ? payload.notOnCard : payload.added).map(({ id, title }, index) => (
								<div key={id || `${source}-${index}`}>
									<BilingualText value={title} />
									{!id && (
										<p className="text-sm text-ink-secondary">{t("overview.titleUnchanged")}</p>
									)}
								</div>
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
		case "google_replace":
			return <GoogleReplace item={item} answer={answer} />;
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
					key={item.revision}
					cardId={item.cardId}
					fields={reviewPayloadSchemas.field_uncertain.parse(item.payload).fields}
					id={item.personId}
					checked={() => answer({ action: "checked" })}
				/>
			);
		case "duplicate_role":
			return item.personId ? (
				<RoleQuestion
					key={item.revision}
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
					key={item.revision}
					payload={reviewPayloadSchemas.tag_suggestion.parse(item.payload)}
					answer={answer}
				/>
			);
	}
}

function useQuestionAnimation(position: number) {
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
	return fieldset;
}

function useReviewAnswer(item: ReviewItem, people: ReviewList["people"], onAnswered: () => void) {
	const t = useT();
	const toast = useToast();
	const undo = useChange(peopleApi.unmerge, (result) =>
		toast.success((translate) => personUndoMessage(translate, result), { durationMs: 12000 }),
	);
	const change = useChange(
		(answer: ReviewAnswer) => overviewApi.answer(item.id, answer),
		(result, answer) => {
			if (result.item.status !== "open") onAnswered();
			if (answer.action !== "merge") return;
			const {
				mergedId: merged,
				keptId,
				item: { mergeId },
			} = result;
			if (merged && mergeId && keptId)
				toast.success(
					(translate) => <Link href={`/people/${merged}`}>{translate("overview.merged")}</Link>,
					{
						durationMs: 12000,
						action: {
							label: (translate) => translate("overview.undo"),
							onClick: () => {
								void undo.mutateAsync({ mergedId: merged, mergeId }).catch((error: Error) => {
									if (laterRoleMergeLink(t, error, keptId))
										toast.error((translate) => laterRoleMergeLink(translate, error, keptId), {
											durationMs: 0,
										});
									else toast.error((translate) => errorText(translate, error));
								});
							},
						},
					},
				);
		},
	);
	const client = useQueryClient();
	const remember = useReviewNotice();
	const messages = isGoogleReview(item.kind)
		? ({ ...googleMessages, conflict: "overview.googleStale" } as const)
		: undefined;
	function answer(value: ReviewAnswer) {
		remember(null);
		const payload =
			item.kind === "duplicate_person"
				? reviewPayloadSchemas.duplicate_person.safeParse(item.payload).data
				: undefined;
		if (
			payload?.scope === "pair" &&
			(value.action === "merge" || value.action === "different" || value.action === "dismiss")
		)
			value = { ...value, personIds: payload.personIds };
		else if (
			value.action === "checked" ||
			value.action === "assign_face" ||
			value.action === "reject_face" ||
			value.action === "accept_tags" ||
			value.action === "title_history" ||
			value.action === "dismiss"
		)
			value = { ...value, revision: item.revision };
		void change.mutateAsync(value).catch((error: Error) => {
			if (error instanceof ApiError && error.code === "conflict") {
				if (payload?.scope === "pair") refreshPair(client, ...payload.personIds);
				else if (error.reason === "review_changed")
					void client.invalidateQueries({ queryKey: queryKeys.review });
			}
			remember({ name: answerSubject(item, people), error, messages });
		});
	}
	return { change, messages, answer };
}

function QuestionHeader({ item, page }: { item: ReviewItem; page: ReviewList }) {
	const t = useT();
	const person = item.personId ? page.people[item.personId] : null;
	const thumb = item.cardId ? page.cardThumbs[item.cardId] : null;
	return (
		<>
			<h2 tabIndex={-1} className="text-lg font-semibold">
				{item.kind === "google_replace"
					? t("overview.googleReplaceTitle", {
							name:
								(person && (joinBilingual(person.name) || person.nickname)) || t("people.unnamed"),
						})
					: item.kind === "duplicate_person"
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
		</>
	);
}

export function Question({
	item,
	page,
	position,
	onAnswered,
	reload,
	highlighted,
}: {
	item: ReviewItem;
	page: ReviewList;
	position: number;
	/** Called when the server closed the question after this window's answer. */
	onAnswered: () => void;
	reload: () => void;
	/** The question a link pointed at (`/review?id=…`). */
	highlighted: boolean;
}) {
	const t = useT();
	const online = useOnline();
	const fieldset = useQuestionAnimation(position);
	const { change, messages, answer } = useReviewAnswer(item, page.people, onAnswered);
	return (
		<Card
			as="article"
			id={`review-${item.id}`}
			className={highlighted ? "space-y-3 ring-2 ring-brand-500" : "space-y-3"}
			padding="sm"
			aria-current={highlighted ? "true" : undefined}
		>
			<QuestionHeader item={item} page={page} />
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
				{!isGoogleReview(item.kind) &&
					!(item.kind === "duplicate_person" && item.payload.scope === "pair") && (
						<DismissQuestion answer={answer} />
					)}
			</fieldset>
		</Card>
	);
}
