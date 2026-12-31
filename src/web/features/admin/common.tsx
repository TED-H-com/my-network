import { type UseQueryResult, useQuery, useQueryClient } from "@tanstack/react-query";
import type { LucideIcon } from "lucide-react";
import { type ReactNode, type Ref, useId, useRef, useSyncExternalStore } from "react";
import { admin } from "../../data/admin.ts";
import { ApiError, SESSION_ENDED } from "../../data/client.ts";
import { type ErrorMessages, errorText } from "../../data/errors.ts";
import { queryKeys } from "../../data/keys.ts";
import { useSubmission } from "../../data/submission.ts";
import { unsentCount } from "../../data/uploads.ts";
import { joinSentences, type TranslateFn, useT } from "../../i18n/index.tsx";
import { useFocusOnChange } from "../../ui/focus.ts";
import { Card, ErrorState, Skeleton, useToast } from "../../ui/index.ts";
import type { ActionError } from "../../ui/recoveryFocus.tsx";
import { LimitButton } from "../../ui/textLimits.tsx";

function subscribe(listener: () => void) {
	window.addEventListener("online", listener);
	window.addEventListener("offline", listener);
	return () => {
		window.removeEventListener("online", listener);
		window.removeEventListener("offline", listener);
	};
}
export function useOnline() {
	return useSyncExternalStore(subscribe, () => navigator.onLine);
}
export function useStorage() {
	return useQuery({ queryKey: [...queryKeys.settings, "storage"], queryFn: admin.storage });
}

/** Replace focus lost with the action button, but leave a user's new focus alone. */
export function useResultHeading(result: unknown, ready = true) {
	const heading = useRef<HTMLHeadingElement>(null);
	useFocusOnChange(result, () =>
		ready && document.activeElement === document.body ? heading.current : null,
	);
	return heading;
}

export async function signOutDescription(t: TranslateFn, message: string) {
	const count = await unsentCount();
	return joinSentences(message, count > 0 && t("admin.unsent", { count }));
}

export function useAction<T, Input = void>(
	fn: (input: Input) => Promise<T>,
	refresh: "settings" | "session" | "all" | "none" = "settings",
	saved = false,
) {
	const client = useQueryClient();
	const t = useT();
	const { showToast } = useToast();
	return useSubmission({
		mutationFn: fn,
		gcTime: 0,
		onSuccess: () => {
			if (saved) showToast({ message: t("admin.saved"), variant: "success" });
			if (refresh === "all") void client.invalidateQueries();
			if (refresh === "settings") {
				void client.invalidateQueries({ queryKey: queryKeys.settings });
				void client.invalidateQueries({ queryKey: queryKeys.dashboard });
			}
			if (refresh === "session") {
				window.dispatchEvent(new Event(SESSION_ENDED));
			}
		},
	});
}

export function Loaded<T>({
	query,
	children,
}: {
	query: UseQueryResult<T>;
	children: (data: T) => ReactNode;
}) {
	const t = useT();
	const online = useOnline();
	return (
		<>
			{query.error && (
				<ErrorState
					compact
					description={errorText(t, query.error)}
					onRetry={online ? () => void query.refetch() : undefined}
				/>
			)}
			{query.data !== undefined
				? children(query.data)
				: query.isPending && <Skeleton variant="card" />}
		</>
	);
}
export function Failure({
	error,
	actionError = error,
	reload,
	description,
	messages,
}: {
	actionError?: ActionError;
	error: Error | null;
	reload?: () => void;
	description?: string;
	messages?: ErrorMessages;
}) {
	const t = useT();
	const online = useOnline();
	if (!error) return null;
	return (
		<ErrorState
			compact
			actionError={actionError}
			title={t("admin.failed")}
			description={description ?? errorText(t, error, messages)}
			retryLabel={t("admin.reload")}
			onRetry={
				online && error instanceof ApiError && error.code === "conflict" ? reload : undefined
			}
		/>
	);
}
export function Panel({
	title,
	icon: Icon,
	children,
	id,
}: {
	title: string;
	icon: LucideIcon;
	children: ReactNode;
	id?: string;
}) {
	return (
		<Card
			as="section"
			aria-label={title}
			id={id}
			padding="none"
			className="min-w-0 scroll-mt-20 [overflow-wrap:anywhere]"
		>
			<h2
				tabIndex={-1}
				className="flex items-center gap-3 border-b border-hairline px-4 py-4 text-lg font-semibold md:px-6 focus-visible:-outline-offset-4"
			>
				<Icon aria-hidden="true" className="size-5 shrink-0 text-brand-700" />
				{title}
			</h2>
			<div className="grid grid-cols-1 gap-4 p-4 text-sm leading-relaxed text-ink-secondary md:p-6">
				{children}
			</div>
		</Card>
	);
}
export function Facts({ rows }: { rows: [string, ReactNode][] }) {
	return (
		<dl className="divide-y divide-hairline rounded-xl bg-surface-subtle px-4">
			{rows.map(([label, value]) => (
				<div key={label} className="grid grid-cols-[minmax(0,1fr)_minmax(0,2fr)] gap-3 py-2.5">
					<dt>{label}</dt>
					<dd className="font-medium text-ink-primary">{value}</dd>
				</div>
			))}
		</dl>
	);
}
export function Save({
	ref,
	pending,
	disabled = false,
	label,
	onClick,
}: {
	ref?: Ref<HTMLButtonElement>;
	pending: boolean;
	disabled?: boolean;
	label?: string;
	onClick: () => void;
}) {
	const online = useOnline();
	const t = useT();
	return (
		<LimitButton
			className="sm:justify-self-start"
			disabled={!online || disabled}
			ref={ref}
			loading={pending}
			onClick={onClick}
		>
			{label ?? t("admin.save")}
		</LimitButton>
	);
}

export function FileField({
	label,
	accept,
	file,
	disabled,
	onPick,
}: {
	label: string;
	accept: string;
	file: File | undefined;
	disabled?: boolean;
	onPick: (file: File | undefined) => void;
}) {
	const t = useT();
	const id = useId();
	return (
		<div className="grid min-w-0 content-start gap-1.5">
			<label htmlFor={id} className="text-sm font-medium text-ink-primary">
				{label}
			</label>
			<div className="relative">
				<input
					id={id}
					className="peer sr-only left-1 top-1"
					type="file"
					accept={accept}
					disabled={disabled}
					aria-describedby={`${id}-name`}
					onChange={(event) => onPick(event.currentTarget.files?.[0])}
				/>
				<label
					htmlFor={id}
					className="inline-flex min-h-11 items-center rounded-xl border border-control-border px-4 font-medium text-ink-primary cursor-pointer hover:bg-surface-subtle peer-disabled:opacity-55 peer-focus-visible:outline-2 peer-focus-visible:outline-brand-500"
				>
					{t("admin.chooseFile")}
				</label>
			</div>
			<span id={`${id}-name`} aria-live="polite" className="wrap-anywhere">
				{file?.name || t("admin.noFile")}
			</span>
			{file?.size === 0 && (
				<p role="alert" className="text-danger-700">
					{t("admin.emptyFile")}
				</p>
			)}
		</div>
	);
}
