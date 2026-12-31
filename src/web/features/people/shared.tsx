import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useSyncExternalStore } from "react";
import { Link } from "wouter";
import { blobUrl, type PeopleQuery } from "../../../shared/api.ts";
import { isEmptyBilingual } from "../../../shared/bilingual.ts";
import type { PersonSummary } from "../../../shared/model.ts";
import { ApiError } from "../../data/client.ts";
import { errorText } from "../../data/errors.ts";
import { queryKeys } from "../../data/keys.ts";
import { peopleApi, peopleUrl } from "../../data/people.ts";
import { type FinishSave, useSaveCompletion } from "../../data/saveCompletion.tsx";
import { useSubmission } from "../../data/submission.ts";
import { useT } from "../../i18n/index.tsx";
import { Avatar, BilingualText, ErrorState, Select, Skeleton } from "../../ui/index.ts";

function subscribe(callback: () => void) {
	window.addEventListener("online", callback);
	window.addEventListener("offline", callback);
	return () => {
		window.removeEventListener("online", callback);
		window.removeEventListener("offline", callback);
	};
}
export function useOnline() {
	return useSyncExternalStore(subscribe, () => navigator.onLine);
}

export function useChange<T, U>(
	mutationFn: (input: T) => Promise<U>,
	success?: (value: U, finish: FinishSave) => void,
) {
	const client = useQueryClient();
	const finish = useSaveCompletion();
	return useSubmission({
		mutationFn,
		onSuccess: (value) => {
			for (const root of [
				"people",
				"person",
				"self",
				"organizations",
				"organization",
				"cards",
				"card",
				"tags",
				"dashboard",
				"review",
				"settings",
			]) {
				void client.invalidateQueries({ queryKey: [root] });
			}
			success?.(value, finish);
		},
	});
}
export function usePerson(id: string) {
	return useQuery({
		queryKey: queryKeys.person(id),
		queryFn: () => peopleApi.person(id),
		enabled: !!id,
	});
}
export const listKey = (query: Partial<PeopleQuery>) => [
	...queryKeys.people,
	"pages",
	peopleUrl(query),
];
export function usePeople(query: Partial<PeopleQuery>, enabled = true) {
	return useInfiniteQuery({
		queryKey: listKey(query),
		enabled,
		initialPageParam: query.cursor,
		queryFn: ({ pageParam }) => peopleApi.list({ ...query, cursor: pageParam }),
		getNextPageParam: (last) => last.nextCursor,
	});
}
export function useTags() {
	return useQuery({ queryKey: queryKeys.tags, queryFn: peopleApi.tags });
}
export function usePeopleSettings() {
	return useQuery({
		queryKey: [...queryKeys.settings, "people-ai"],
		queryFn: peopleApi.settings,
	});
}
export function useProvider() {
	const t = useT();
	const settings = usePeopleSettings();
	return {
		provider: settings.data?.ai.provider ?? t("people.provider"),
		pending: settings.isPending,
	};
}

export function Problem({
	error,
	actionError = error,
	retry,
}: {
	actionError?: Error | null;
	error: Error | null;
	retry?: (() => void) | undefined;
}) {
	const t = useT();
	const online = useOnline();
	if (!error) return null;

	if (error instanceof ApiError && error.code === "busy")
		return (
			<ErrorState
				actionError={actionError}
				compact
				title={errorText(t, error)}
				onRetry={online ? retry : undefined}
			/>
		);
	const quota = error instanceof ApiError && error.code === "quota_exceeded";
	const missing = error instanceof ApiError && error.code === "not_configured";
	return (
		<ErrorState
			actionError={actionError}
			compact
			className="[overflow-wrap:anywhere]"
			title={t("admin.failed")}
			description={
				<>
					{errorText(t, error)}{" "}
					{missing && (
						<Link className="inline-flex min-h-11 min-w-11 items-center underline" to="/settings">
							{t("nav.settings")}
						</Link>
					)}
				</>
			}
			onRetry={online && !quota ? retry : undefined}
		/>
	);
}
export function Loading({ query }: { query: { error: Error | null; refetch: () => unknown } }) {
	return query.error ? (
		<Problem actionError={null} error={query.error} retry={query.refetch} />
	) : (
		<Skeleton variant="card" />
	);
}

type BasicPerson = Pick<PersonSummary, "name" | "nickname" | "avatarSha">;
export function Portrait({ person, size = 40 }: { person: BasicPerson; size?: 40 | 56 | 96 }) {
	return (
		<Avatar
			src={person.avatarSha ? blobUrl(person.avatarSha) : null}
			name={isEmptyBilingual(person.name) ? person.nickname : person.name}
			size={size}
			alt=""
		/>
	);
}
export function Name({ person, large = false }: { person: BasicPerson; large?: boolean }) {
	const t = useT();
	return isEmptyBilingual(person.name) ? (
		<strong>{person.nickname || t("people.unnamed")}</strong>
	) : (
		<BilingualText value={person.name} size={large ? "lg" : "md"} />
	);
}
export function FileLink({
	href,
	children,
	disabled = false,
}: {
	href: string;
	children: ReactNode;
	disabled?: boolean;
}) {
	const online = useOnline();
	const style =
		"inline-flex min-h-11 items-center justify-center rounded-xl px-3 py-2 text-sm font-medium text-brand-700 hover:bg-surface-tint";
	return online && !disabled ? (
		<a className={style} href={href} download rel="noopener noreferrer">
			{children}
		</a>
	) : (
		<span aria-disabled="true" className={`${style} opacity-50`}>
			{children}
		</span>
	);
}

export function Choice<T extends string>({
	label,
	value,
	values,
	change,
	display,
}: {
	label: string;
	value: T;
	values: readonly T[];
	change: (value: T) => void;
	display?: (value: T) => string;
}) {
	return (
		<Select
			label={label}
			value={value}
			options={values.map((v) => ({ value: v, label: display ? display(v) : v }))}
			onValueChange={(v) => {
				const entry = values.find((item) => v === item);
				if (entry !== undefined) change(entry);
			}}
		/>
	);
}
