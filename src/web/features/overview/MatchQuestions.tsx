import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Link } from "wouter";
import { blobUrl } from "../../../shared/api.ts";
import { isEmptyBilingual, joinBilingual } from "../../../shared/bilingual.ts";
import { previewMergeLimit } from "../../../shared/merge-preview.ts";
import type { Contact, PersonSummary } from "../../../shared/model.ts";
import type { DuplicatePersonPayload, FaceMatchPayload } from "../../../shared/review.ts";
import type { ReviewList } from "../../../shared/review-answer.ts";
import { mergeLimitMessage } from "../../data/errors.ts";
import { queryKeys } from "../../data/keys.ts";
import { usePerson, useSettings } from "../../data/overview.ts";
import { joinSentences, useT } from "../../i18n/index.tsx";
import {
	Avatar,
	Badge,
	BilingualText,
	Button,
	useConfirm,
	useLiveRegionReady,
} from "../../ui/index.ts";
import { PersonMergePreview } from "../people/MergeRole.tsx";
import { type Answer, refreshPair } from "./answer.ts";
import { DismissQuestion, PersonLink, Status } from "./Shared.tsx";

function Contacts({ items }: { items: Contact[] }) {
	const t = useT();
	return items.map((item) => (
		<p className="mt-1 text-sm text-ink-secondary" key={item.id}>
			{[item.label, item.value, item.valueLatin, item.extension].filter(Boolean).join(" · ")}{" "}
			{item.status === "retired" && <Badge>{t("people.retired")}</Badge>}
		</p>
	));
}

function Comparison({ person }: { person: ReturnType<typeof usePerson> }) {
	const t = useT();

	const data = person.data;
	return (
		<div className="min-w-0 rounded-xl bg-surface-subtle p-3">
			<Status query={person} />
			{data && (
				<>
					<PersonLink person={data} stack />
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

export function Duplicate({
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
						className="flex min-h-11 items-center justify-center rounded-xl bg-brand-700 px-4 py-2 text-center font-medium text-on-accent hover:bg-brand-900"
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
	const [keep, choose] = useState(payload.personIds[0]);
	const client = useQueryClient();
	const [first, second] = payload.personIds;
	const people = [usePerson(first), usePerson(second)] as const;
	const moved = payload.personIds.some((id, i) => {
		const detail = people[i]?.data;
		return page.people[id]?.status === "merged" || (detail && detail.id !== id);
	});
	const unavailable = payload.personIds.some((id, i) => !page.people[id] || people[i]?.isError);
	const ready = !moved && !unavailable && people.every((person) => person.isSuccess);
	const refreshed = useRef(false);
	useEffect(() => {
		// A failed detail can return to pending on retry. Refresh once until
		// the question matches again, or a different pair mounts.
		if (ready) refreshed.current = false;
		if ((moved || unavailable) && !refreshed.current) {
			refreshed.current = true;
			refreshPair(client, first, second);
		}
	}, [client, first, second, moved, unavailable, ready]);
	async function reload() {
		// Invalidation alone reuses an in-flight query when it has no data yet.
		await Promise.all(
			payload.personIds.map(
				(id, i) =>
					people[i]?.isPending &&
					client.cancelQueries({ queryKey: queryKeys.person(id), exact: true }),
			),
		);
		refreshPair(client, first, second);
	}
	const actions = useRef<HTMLFieldSetElement>(null);
	// A confirmation can outlive the comparison that opened it.
	const answerPair: Answer = (value) => {
		if (actions.current?.disabled === false) answer(value);
	};
	const kept = people[keep === payload.personIds[0] ? 0 : 1].data;
	const incoming = people[keep === payload.personIds[0] ? 1 : 0].data;
	const limit = ready && kept && incoming && previewMergeLimit(kept, incoming);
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
							<Comparison person={people[i]} />
						</div>
					);
				})}
			</div>
			{!ready && (
				<PairStatus
					pending={people.some((person) => person.isPending)}
					problem={moved ? t("overview.reviewMoved") : unavailable ? t("overview.missing") : null}
					reload={reload}
				/>
			)}
			{ready && kept && incoming && <PersonMergePreview kept={kept} incoming={incoming} />}
			{limit && (
				<p role="alert" className="text-danger-700">
					{mergeLimitMessage(t, limit)}
				</p>
			)}
			<fieldset ref={actions} disabled={!ready} className="min-w-0 space-y-3">
				<PairActions keep={keep} name={name(keep)} answer={answerPair} mergeDisabled={!!limit} />
				<DismissQuestion answer={answerPair} />
			</fieldset>
		</>
	);
}

function PairStatus({
	pending,
	problem,
	reload,
}: {
	pending: boolean;
	problem: string | null;
	reload: () => void;
}) {
	const t = useT();
	const live = useLiveRegionReady();
	const [slow, setSlow] = useState(false);
	useEffect(() => {
		if (!pending) {
			setSlow(false);
			return;
		}
		if (slow) return;
		// Match the upload queue's two-minute request limit, but let a late read finish.
		const timer = window.setTimeout(() => setSlow(true), 120_000);
		return () => window.clearTimeout(timer);
	}, [pending, slow]);
	const loading = slow
		? t("overview.reviewSlow")
		: `${t("nav.personDetail")} · ${t("common.loading")}`;
	return (
		<div className="text-sm">
			<p role="status">{live && joinSentences(problem, pending && loading)}</p>
			{(problem || slow) && (
				<Button
					variant="ghost"
					size="sm"
					onClick={(event) => {
						// A keyboard press loses its place when the button disappears, so hand focus to the
						// question now. Nothing is scheduled: a later response must never move focus.
						if (event.detail === 0 && document.activeElement === event.currentTarget)
							event.currentTarget.closest("article")?.querySelector("h2")?.focus();
						setSlow(false);
						reload();
					}}
				>
					{t("overview.reload")}
				</Button>
			)}
		</div>
	);
}

function PairActions({
	keep,
	name,
	answer,
	mergeDisabled,
}: {
	keep: string;
	name: string;
	answer: Answer;
	mergeDisabled: boolean;
}) {
	const t = useT();
	const confirm = useConfirm();
	return (
		<div className="grid grid-cols-2 gap-2">
			<Button
				disabled={mergeDisabled}
				onClick={async () => {
					if (
						await confirm({
							title: t("overview.merge"),
							description: (
								<span className="wrap-anywhere">{t("overview.mergeHelp", { name })}</span>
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
	);
}

function FaceComparison({ person, crop }: { person: PersonSummary; crop: string | undefined }) {
	const t = useT();
	return (
		<div className="grid grid-cols-2 gap-2 text-center text-sm text-ink-secondary">
			<figure className="grid justify-items-center gap-1">
				<Avatar size={96} alt={t("overview.faceCrop")} src={crop && blobUrl(crop)} />
				<figcaption>{t("overview.faceCrop")}</figcaption>
			</figure>
			<figure className="grid justify-items-center gap-1">
				<Avatar size={96} name={person.name} src={person.avatarSha && blobUrl(person.avatarSha)} />
				<figcaption>{t("people.currentAvatar")}</figcaption>
			</figure>
		</div>
	);
}

export function Faces({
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
						<FaceComparison person={person} crop={crop} />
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
