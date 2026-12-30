import { onlineManager } from "@tanstack/react-query";
import { ChevronRight } from "lucide-react";
import { type ReactNode, useSyncExternalStore } from "react";
import { Link } from "wouter";
import { blobUrl } from "../../../shared/api.ts";
import { isEmptyBilingual, joinBilingual } from "../../../shared/bilingual.ts";
import type { PersonDetail, PersonSummary } from "../../../shared/model.ts";
import type { FaceState } from "../../../shared/vocab.ts";
import { ApiError } from "../../data/client.ts";
import { type ErrorMessages, errorText } from "../../data/errors.ts";
import { useT } from "../../i18n/index.tsx";
import {
	Avatar,
	BilingualText,
	Button,
	ErrorState,
	LoadMore,
	Skeleton,
	useConfirm,
} from "../../ui/index.ts";
import { type ActionError, firstError } from "../../ui/recoveryFocus.tsx";
import type { Answer } from "./answer.ts";

export function DismissQuestion({ answer }: { answer: Answer }) {
	const t = useT();
	const confirm = useConfirm();
	return (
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
	);
}

const subscribe = onlineManager.subscribe.bind(onlineManager);
export function useOnline() {
	return useSyncExternalStore(subscribe, () => onlineManager.isOnline() && navigator.onLine);
}
export function Status({
	query,
}: {
	query: { isPending: boolean; error: Error | null; refetch: () => unknown };
}) {
	const t = useT();
	const online = useOnline();
	if (query.error)
		return (
			<ErrorState
				compact
				description={errorText(t, query.error)}
				onRetry={online ? () => query.refetch() : undefined}
			/>
		);
	return query.isPending ? <Skeleton variant="card" /> : null;
}
export function More({
	query,
}: {
	query: { hasNextPage: boolean; isFetching: boolean; fetchNextPage: () => unknown };
}) {
	const online = useOnline();
	return (
		<LoadMore
			autoLoad={false}
			hasMore={online && query.hasNextPage}
			loading={query.isFetching}
			onLoadMore={() => query.fetchNextPage()}
		/>
	);
}
export function Problem({
	messages,
	error: errors,
	actionError = errors,
	reload,
}: {
	actionError?: ActionError;
	messages?: ErrorMessages | undefined;
	error: ActionError;
	reload?: (() => unknown) | undefined;
}) {
	const t = useT();
	const confirm = useConfirm();
	const online = useOnline();
	const error = firstError(errors);
	if (!error) return null;
	const canReload = online && reload && error instanceof ApiError && error.code === "conflict";
	return (
		<ErrorState
			compact
			actionError={actionError}
			title={t("overview.changeError")}
			description={errorText(t, error, messages)}
			retryLabel={t("overview.reload")}
			onRetry={
				canReload
					? async () => {
							if (
								await confirm({
									title: t("overview.reloadWarning"),
									confirmLabel: t("overview.reload"),
								})
							)
								reload();
						}
					: undefined
			}
		/>
	);
}

export const linkStyle =
	"inline-flex min-h-11 min-w-11 items-center justify-end text-sm font-medium text-brand-700 hover:underline";
export function FaceNotice({ state }: { state: FaceState }) {
	const t = useT();
	return state === "ready" ? null : (
		<Link className={linkStyle} href="/settings">
			{t(`overview.face.${state}`)} · {t("nav.settings")}
		</Link>
	);
}
export function PersonLink({
	person,
	children,
	stack = false,
	segments = false,
	member = false,
}: {
	person: PersonSummary | PersonDetail;
	children?: ReactNode;
	stack?: boolean;
	segments?: boolean;
	member?: boolean;
}) {
	const t = useT();
	const role = "headline" in person ? person.headline : null;
	return (
		<Link
			href={`/people/${person.id}`}
			className={`flex min-h-11 min-w-0 gap-3 rounded-xl py-2 hover:bg-surface-subtle wrap-anywhere ${stack ? "flex-col" : member ? "items-start" : "items-center"}`}
		>
			<Avatar
				alt=""
				name={person.name}
				src={person.avatarSha ? blobUrl(person.avatarSha) : null}
				size={stack ? 56 : 40}
			/>
			<span className="min-w-0">
				{isEmptyBilingual(person.name) ? (
					person.nickname || t("overview.unnamed")
				) : (
					<BilingualText value={person.name} />
				)}
				<span className="block text-sm text-ink-secondary">
					{children ??
						(role &&
							(segments ? (
								<span className="flex flex-wrap gap-x-2">
									{(["organization", "title"] as const).map((key) => (
										<span className="inline-block max-w-full" key={key}>
											{joinBilingual(role[key])}
										</span>
									))}
								</span>
							) : (
								[joinBilingual(role.organization), joinBilingual(role.title)]
									.filter(Boolean)
									.join(" · ")
							)))}
				</span>
			</span>
			{member && (
				<ChevronRight
					aria-hidden="true"
					className="ml-auto size-4 shrink-0 self-center text-ink-tertiary"
				/>
			)}
		</Link>
	);
}
