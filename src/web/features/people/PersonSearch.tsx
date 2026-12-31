import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { blobUrl, type CardCandidate } from "../../../shared/api.ts";
import { joinBilingual } from "../../../shared/bilingual.ts";
import type { PersonSummary } from "../../../shared/model.ts";
import { cardsApi } from "../../data/cards.ts";
import { queryKeys } from "../../data/keys.ts";
import { useT } from "../../i18n/index.tsx";
import {
	Avatar,
	Badge,
	BilingualText,
	Button,
	EmptyState,
	LoadMore,
	SearchInput,
	Skeleton,
} from "../../ui/index.ts";
import { QueryError } from "../QueryError.tsx";
import { personLabel } from "./model.ts";

export function PersonChoice({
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
					name: personLabel(person, t("cards.unnamed")),
				})}
			</Button>
		</div>
	);
}

export function PersonSearch({
	pick,
	create,
	excludeId,
}: {
	pick: (person: PersonSummary) => void;
	create?: () => void;
	excludeId?: string | null;
}) {
	const t = useT();
	const [q, setQ] = useState("");
	const results = useInfiniteQuery({
		queryKey: [...queryKeys.people, "card-match", q],
		queryFn: ({ pageParam }) => cardsApi.people(q, pageParam),
		initialPageParam: null as string | null,
		getNextPageParam: (page) => page.nextCursor,
	});
	const people = results.data?.pages
		.flatMap((page) => page.items)
		.filter((person) => person.id !== excludeId);
	return (
		<div className="space-y-3 [overflow-wrap:anywhere]">
			<SearchInput onSearch={setQ} maxLength={200} />
			<QueryError query={results} />
			{results.isPending && <Skeleton variant="card" />}
			{people?.length === 0 && !results.hasNextPage && (
				<EmptyState
					titleAs="h3"
					title={t("cards.noMatch")}
					action={
						create && (
							<Button variant="secondary" onClick={create}>
								{t("cards.new")}
							</Button>
						)
					}
				/>
			)}
			{people?.map((person) => (
				<PersonChoice key={person.id} person={person} pick={() => pick(person)} />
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
