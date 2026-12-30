import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { Search, UserPlus } from "lucide-react";
import { useState } from "react";
import { blobUrl, type CardCandidate, type CardDetail } from "../../../shared/api.ts";
import { joinBilingual } from "../../../shared/bilingual.ts";
import {
	type ConfirmPreview,
	type PreviewRequest,
	type Relationship,
	relationshipSchema,
} from "../../../shared/confirm.ts";
import {
	type CardDraft,
	type DraftIdentity,
	HISTORY_DECISIONS,
} from "../../../shared/extraction.ts";
import type { PersonSummary } from "../../../shared/model.ts";
import { cardsApi } from "../../data/cards.ts";
import { ApiError } from "../../data/client.ts";
import { errorText } from "../../data/errors.ts";
import { queryKeys } from "../../data/keys.ts";
import { useSaveCompletion } from "../../data/saveCompletion.tsx";
import { useSubmission } from "../../data/submission.ts";
import { gapBetween, useT } from "../../i18n/index.tsx";
import {
	Avatar,
	Badge,
	BilingualText,
	Button,
	Card,
	Checkbox,
	EmptyState,
	ErrorState,
	LoadMore,
	SearchInput,
	SectionHeader,
	Select,
	Skeleton,
	useConfirm,
} from "../../ui/index.ts";
import { Alert } from "../../ui/recoveryFocus.tsx";
import { forMatch } from "./model.ts";
import { QueryError, useInvalidate, useOnline } from "./shared.tsx";

function Choice({
	person,
	candidate,
	strongest,
	pick,
}: {
	person: PersonSummary;
	candidate?: CardCandidate;
	strongest?: boolean;
	pick: () => void;
}) {
	const t = useT();
	const details = useQuery({
		queryKey: queryKeys.person(person.id),
		queryFn: () => cardsApi.person(person.id),
		enabled: !!candidate,
	});
	return (
		<div
			className={
				strongest
					? "grid gap-2 rounded-xl border border-brand-500 p-3"
					: "grid gap-2 border-t border-hairline pt-3"
			}
		>
			<div className="flex items-start gap-3">
				<Avatar size={56} name={person.name} src={person.avatarSha && blobUrl(person.avatarSha)} />
				<div className="min-w-0 space-y-1">
					<BilingualText value={person.name} />
					{details.data
						? details.data.identities
								.filter((role) => role.isCurrent)
								.map((role) => (
									<p key={role.id} className="text-sm text-ink-secondary">
										{[
											role.organization && joinBilingual(role.organization.name),
											joinBilingual(role.department),
											...role.titles
												.filter((title) => title.isCurrent)
												.map((title) => joinBilingual(title.title)),
										]
											.filter(Boolean)
											.join(" · ")}
									</p>
								))
						: person.headline && (
								<p className="text-sm">
									{joinBilingual(person.headline.organization)}{" "}
									{joinBilingual(person.headline.title)}
								</p>
							)}
					{candidate && (
						<div className="flex flex-wrap gap-2 items-center text-sm text-ink-secondary">
							<Badge
								className="whitespace-normal!"
								tone={strongest || candidate.strength === "likely" ? "brand" : "neutral"}
							>
								{t(`cards.${candidate.strength}`)}
							</Badge>
							{candidate.reasons.map((reason) => t(`cards.match.${reason}`)).join(" · ")}
						</div>
					)}
				</div>
			</div>
			<QueryError query={details} />
			<Button variant="secondary" onClick={pick}>
				{t("cards.pick", {
					name: joinBilingual(person.name) || person.nickname || t("cards.unnamed"),
				})}
			</Button>
		</div>
	);
}

function SearchPeople({ pick }: { pick: (id: string | null) => void }) {
	const t = useT();
	const [q, setQ] = useState("");
	const results = useInfiniteQuery({
		queryKey: [...queryKeys.people, "card-match", q],
		queryFn: ({ pageParam }) => cardsApi.people(q, pageParam),
		initialPageParam: null as string | null,
		getNextPageParam: (page) => page.nextCursor,
	});
	return (
		<div className="space-y-3">
			<SearchInput onSearch={setQ} maxLength={200} />
			<QueryError query={results} />
			{results.isPending && <Skeleton variant="card" />}
			{results.data?.pages[0]?.items.length === 0 && (
				<EmptyState
					titleAs="h3"
					title={t("cards.noMatch")}
					action={
						<Button variant="secondary" onClick={() => pick(null)}>
							{t("cards.new")}
						</Button>
					}
				/>
			)}
			{results.data?.pages
				.flatMap((page) => page.items)
				.map((person) => (
					<Choice key={person.id} person={person} pick={() => pick(person.id)} />
				))}
			<LoadMore
				hasMore={results.hasNextPage}
				autoLoad={false}
				loading={results.isFetchingNextPage}
				onLoadMore={() => void results.fetchNextPage()}
			/>
		</div>
	);
}

// The stored value a card line meets, set off the way the language sets off a note.
function StoredNote({ value, stored }: { value: string; stored: string }) {
	const t = useT();
	const note = t("cards.stored", { value: stored });
	return (
		<span className="text-ink-secondary">
			{gapBetween(value, note)}
			{note}
		</span>
	);
}

function Preview({ value, update }: { value: ConfirmPreview; update: (draft: CardDraft) => void }) {
	const t = useT();
	const { draft, changes, edit, questions } = value;
	const roles = edit.identities.flatMap((role) =>
		role.id === null
			? []
			: [
					{
						value: role.id,
						label:
							[
								joinBilingual(role.organization),
								joinBilingual(role.department),
								...role.titles.map((entry) => joinBilingual(entry.title)),
							]
								.filter(Boolean)
								.join(" · ") || t("cards.unnamed"),
					},
				],
	);
	const lines = (index: number | null) => (
		<ul className="list-disc pl-5 space-y-1 text-sm">
			{changes
				.filter((change) => change.identityIndex === index)
				.map((change, i) => (
					// biome-ignore lint/suspicious/noArrayIndexKey: Read-only lines can be identical and have no id.
					<li key={`${change.kind}-${i}`}>
						{t(`cards.changes.${change.kind}`)} {change.value}
						{change.stored && <StoredNote value={change.value} stored={change.stored} />}
					</li>
				))}
		</ul>
	);
	return (
		<>
			<h3 className="text-lg font-semibold">{t("cards.preview")}</h3>
			<BilingualText value={edit.name} />
			{lines(null)}
			{draft.identities.map((role, index) => {
				function patch(part: Partial<DraftIdentity>) {
					update({
						...draft,
						identities: draft.identities.map((item, i) =>
							index === i ? { ...item, ...part } : item,
						),
					});
				}
				return (
					<div
						key={t("cards.role", { n: index + 1 })}
						className="grid gap-3 border-t border-hairline pt-3"
					>
						<strong>
							{t("cards.role", { n: index + 1 })} {joinBilingual(role.organization)}
						</strong>
						{roles.length > 0 && (
							<Select
								label={t("cards.link")}
								value={role.identityId ?? ""}
								options={[
									{ value: "", label: t("cards.newRole") },
									...roles.map((option) => ({
										...option,
										disabled: draft.identities.some(
											(entry, i) => index !== i && entry.identityId === option.value,
										),
									})),
								]}
								onValueChange={(id) => patch({ identityId: id || null, historyDecision: null })}
							/>
						)}
						{role.identityId && (
							<Select
								label={t("cards.history")}
								options={[
									{ value: "", label: t("cards.later") },
									...HISTORY_DECISIONS.map((value) => ({
										value,
										label: t(`cards.historyOption.${value}`),
									})),
								]}
								value={role.historyDecision ?? ""}
								onValueChange={(choice) =>
									patch({
										historyDecision: HISTORY_DECISIONS.find((item) => item === choice) ?? null,
									})
								}
							/>
						)}
						{lines(index)}
					</div>
				);
			})}
			{questions.length > 0 && (
				<p className="text-sm text-warning-700">
					{t("cards.questions", { count: questions.length })}
				</p>
			)}
			{draft.uncertain.length > 0 && (
				<p className="text-sm text-warning-700">
					{t("cards.outstanding", { count: draft.uncertain.length })}
				</p>
			)}
		</>
	);
}

interface Props {
	card: CardDetail;
	draft: CardDraft;
	relationship: Relationship;
	disabled: boolean;
	done: (id: string) => void;
	beforeConfirm: () => Promise<void>;
	setConfirming: (value: boolean) => void;
}

function useMatchFaces(card: CardDetail) {
	const [selected, setSelected] = useState<string[]>([]);
	const faces = useQuery({
		queryKey: [...queryKeys.card(card.id), "faces"],
		queryFn: () => cardsApi.faces(card.id),
	});
	const photos = faces.data?.photos ?? card.photos;
	// Keep the source for group shots and photos without a usable crop.
	const originals = photos.filter((photo) => photo.faces.length !== 1 || !photo.faces[0]?.cropSha);
	const all = [
		...photos.flatMap((photo) => photo.faces),
		...(faces.data?.printed ?? card.printedFaces),
	];
	const faceIds = selected.filter((id) =>
		all.some((face) => face.id === id && face.personId === null),
	);

	return { faces, originals, all, faceIds, selected, setSelected };
}

type MatchFaces = ReturnType<typeof useMatchFaces>;

/** Keep each preview tied to the draft that requested it. */
function useMatchPreview(card: CardDetail, draft: CardDraft) {
	const preview = useSubmission({
		mutationFn: async ({ input, source }: { input: PreviewRequest; source: CardDraft }) => {
			const personId =
				input.isSelf && input.autoLink
					? ((await cardsApi.self()).person?.id ?? null)
					: input.personId;
			return {
				result: await cardsApi.preview(card.id, { ...input, personId }),
				isSelf: input.isSelf,
				source,
			};
		},
	});
	const showPreview = (input: PreviewRequest) => preview.mutate({ input, source: draft });
	const current = preview.data?.source === draft ? preview.data : undefined;

	return { preview, showPreview, current };
}

function useCardMatch(props: Props, faceIds: string[]) {
	const { card, draft, relationship, disabled, done, beforeConfirm, setConfirming } = props;
	const t = useT();
	const online = useOnline();
	const [searching, setSearching] = useState(false);
	const [changed, setChanged] = useState(false);

	const { preview, showPreview, current } = useMatchPreview(card, draft);
	const finish = useSaveCompletion();
	const invalidate = useInvalidate();
	const save = useSubmission({
		onMutate: () => {
			setChanged(false);
			setConfirming(true);
		},
		onSettled: () => setConfirming(false),
		mutationFn: async ({ result, isSelf, source }: NonNullable<typeof current>) => {
			if (source !== draft)
				throw new ApiError("conflict", t("cards.conflict"), 409, { cardChanged: true });
			await beforeConfirm();
			return cardsApi.confirm(card.id, {
				draft: result.draft,
				personId: result.personId,
				baseUpdatedAt: result.baseUpdatedAt,
				isSelf,
				relationship,
				faceIds,
			});
		},
		onSuccess: ({ personId }) => {
			invalidate();
			finish(`/people/${personId}`, () => done(personId));
		},
		onError: (error, value) => {
			if (
				error instanceof ApiError &&
				error.code === "conflict" &&
				error.reason !== "tag_limit" &&
				!error.details.cardChanged &&
				value.source === draft
			) {
				setChanged(true);
				showPreview({
					draft: value.result.draft,
					autoLink: false,
					personId: value.result.personId,
					isSelf: value.isSelf,
				});
			}
		},
	});
	const pick = (id: string | null, isSelf = false) => {
		setSearching(false);
		setChanged(false);
		save.reset();
		showPreview({ draft: forMatch(draft), personId: id, isSelf, autoLink: true });
	};
	const busy = preview.isPending || save.isPending;

	return {
		searching,
		setSearching,
		pick,
		preview,
		current,
		showPreview,
		save,
		changed,
		online,
		blocked: disabled || busy || !online,
	};
}

type MatchState = ReturnType<typeof useCardMatch>;

function OriginalPhotos({ originals }: Pick<MatchFaces, "originals">) {
	const t = useT();
	if (!originals.length) return null;
	return (
		<div className="flex flex-wrap gap-2">
			{originals.map((photo) => (
				<img
					key={photo.id}
					alt={t("capture.portrait")}
					loading="lazy"
					className="size-24 rounded-xl object-contain bg-surface-subtle"
					src={blobUrl(photo.thumbSha)}
				/>
			))}
		</div>
	);
}

function FaceChoices({ selection }: { selection: MatchFaces }) {
	const t = useT();
	const { all, faceIds, selected, setSelected } = selection;
	if (!all.length) return null;
	return (
		<div>
			<p className="text-sm text-ink-secondary">{t("cards.faces")}</p>
			<div className="flex flex-wrap gap-2">
				{all.map((face, i) => (
					<Checkbox
						key={face.id}
						disabled={
							face.personId !== null || (faceIds.length >= 50 && !selected.includes(face.id))
						}
						checked={selected.includes(face.id)}
						label={
							<span className="block text-sm">
								{face.cropSha && (
									<img
										alt={
											face.source === "person_photo"
												? t("capture.portrait")
												: t("cards.face", { n: i + 1 })
										}
										loading="lazy"
										className="size-16 rounded-full object-cover"
										src={blobUrl(face.cropSha)}
									/>
								)}
								{t(face.source === "card_image" ? "cards.printed" : "cards.photoFace", {
									n: i + 1,
								})}
								{face.personId && t("cards.assigned")}
							</span>
						}
						onCheckedChange={(checked) =>
							setSelected(
								checked ? [...selected, face.id] : selected.filter((id) => id !== face.id),
							)
						}
					/>
				))}
			</div>
		</div>
	);
}

function PersonChoices({ card, match }: { card: CardDetail; match: MatchState }) {
	const t = useT();
	const { searching, setSearching, pick } = match;
	const best = card.candidates.reduce<CardCandidate | undefined>(
		(best, next) => (!best || next.score > best.score ? next : best),
		undefined,
	);

	return (
		<>
			{card.candidates.map((candidate) => (
				<Choice
					key={candidate.personId}
					person={candidate.person}
					candidate={candidate}
					strongest={candidate === best}
					pick={() => pick(candidate.personId, candidate.person.isSelf)}
				/>
			))}
			<Button
				variant="secondary"
				leadingIcon={Search}
				aria-expanded={searching}
				onClick={() => setSearching(!searching)}
			>
				{t("cards.search")}
			</Button>
			{searching && <SearchPeople pick={pick} />}
			<Button variant="secondary" leadingIcon={UserPlus} onClick={() => pick(null)}>
				{t("cards.new")}
			</Button>
			<Button variant="ghost" onClick={() => pick(null, true)}>
				{t("cards.mine")}
			</Button>
		</>
	);
}

function MatchStatus({ match, draft }: { match: MatchState; draft: CardDraft }) {
	const t = useT();
	const { preview, changed, online, save } = match;
	return (
		<>
			{preview.isPending && <Skeleton variant="card" />}
			{changed && (
				<Alert as="p" actionError={save.error} className="text-warning-700">
					{t("cards.changed")}
				</Alert>
			)}
			{preview.error && preview.variables.source === draft && (
				<ErrorState
					compact
					actionError={preview.error}
					description={errorText(t, preview.error)}
					onRetry={
						online
							? () => {
									if (preview.variables) preview.mutate(preview.variables);
								}
							: undefined
					}
				/>
			)}
			{save.error && !changed && (
				<ErrorState
					compact
					title={t("cards.saveFailed")}
					actionError={save.error}
					description={errorText(t, save.error)}
				/>
			)}
		</>
	);
}

function ConfirmMatch({
	match,
	relationship,
	faceCount,
}: {
	match: MatchState;
	relationship: Relationship;
	faceCount: number;
}) {
	const t = useT();
	const ask = useConfirm();
	const { current, save, showPreview, blocked } = match;
	if (!current) return null;
	return (
		<fieldset className="grid min-w-0 gap-4 rounded-xl bg-surface-subtle p-3" disabled={blocked}>
			{current.isSelf && <Badge tone="brand">{t("cards.mine")}</Badge>}
			<Preview
				value={current.result}
				update={(next) =>
					showPreview({
						personId: current.result.personId,
						draft: next,
						autoLink: false,
						isSelf: current.isSelf,
					})
				}
			/>
			<Button
				loading={save.isPending}
				disabled={!relationshipSchema.safeParse(relationship).success}
				onClick={async () => {
					if (
						await ask({
							title: t("cards.confirm"),
							description: t("cards.confirmHint", {
								name: joinBilingual(current.result.edit.name) || t("cards.unnamed"),
								count: faceCount,
							}),
						})
					)
						save.mutate(current);
				}}
			>
				{t("cards.confirm")}
			</Button>
		</fieldset>
	);
}

export function Match(props: Props) {
	const t = useT();
	const { card, draft, relationship } = props;
	const selection = useMatchFaces(card);
	const match = useCardMatch(props, selection.faceIds);
	return (
		<Card className="space-y-3">
			<SectionHeader title={t("cards.who")} />

			<QueryError query={selection.faces} />
			<OriginalPhotos originals={selection.originals} />
			<fieldset className="grid gap-3 min-w-0" disabled={match.blocked}>
				<FaceChoices selection={selection} />
				<PersonChoices card={card} match={match} />
			</fieldset>
			<MatchStatus match={match} draft={draft} />
			<ConfirmMatch
				match={match}
				relationship={relationship}
				faceCount={selection.faceIds.length}
			/>
		</Card>
	);
}
