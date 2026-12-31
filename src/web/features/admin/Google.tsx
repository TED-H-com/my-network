import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Link, useSearch } from "wouter";
import { z } from "zod";
import {
	type GoogleStatus,
	googleClientSchema,
	googleStatusSchema,
} from "../../../shared/google.ts";
import { runGoogleImport } from "../../data/admin.ts";
import { jsonBody, request, requestNoContent } from "../../data/client.ts";
import { errorText, googleConnectMessages, googleMessages } from "../../data/errors.ts";
import { queryKeys } from "../../data/keys.ts";
import { useCurrentScreen } from "../../data/saveCompletion.tsx";
import { timestamp, useLanguage, useT } from "../../i18n/index.tsx";
import { Badge, Button, TextField, useConfirm } from "../../ui/index.ts";
import { LimitButton, TextLimitScope } from "../../ui/textLimits.tsx";
import { CopyField } from "./Access.tsx";
import { Failure, Loaded, useAction, useOnline } from "./common.tsx";
import { Selection } from "./GoogleSelection.tsx";
import { SendAgain } from "./SendAgain.tsx";

const post = { method: "POST" };

function Connect({ state }: { state: GoogleStatus }) {
	const t = useT();
	const online = useOnline();
	const authorization = new URLSearchParams(useSearch()).get("authorization");
	const [clientId, setId] = useState("");
	const [clientSecret, setSecret] = useState("");
	const input = state.configured && !clientId && !clientSecret ? null : { clientId, clientSecret };
	const current = useCurrentScreen();
	const connect = useAction(async () => {
		const { url } = await request(
			"/api/google/start",
			z.object({ url: z.string() }),
			jsonBody("POST", input),
		);
		if (!current()) return;
		setId("");
		setSecret("");
		window.location.assign(url);
	}, "none");
	return (
		<TextLimitScope>
			{state.reconnect && <p role="alert">{t("admin.googleReconnect")}</p>}
			{authorization && (
				<p role="alert">
					{t(
						authorization === "busy"
							? "admin.googleBusy"
							: authorization === "email"
								? "admin.googleEmailScope"
								: "admin.googleDenied",
					)}
				</p>
			)}
			<p>{t(state.configured ? "admin.googleReuse" : "admin.googleSetup")}</p>
			<TextField
				label={t("admin.googleId")}
				autoComplete="off"
				disabled={connect.isPending}
				maxLength={googleClientSchema.shape.clientId.maxLength ?? undefined}
				trimForLimit
				value={clientId}
				onValueChange={setId}
			/>
			<TextField
				type="password"
				autoComplete="new-password"
				label={t("admin.googleSecret")}
				disabled={connect.isPending}
				maxLength={googleClientSchema.shape.clientSecret.maxLength ?? undefined}
				trimForLimit
				value={clientSecret}
				onValueChange={setSecret}
			/>
			<Failure error={connect.error} messages={googleConnectMessages} />
			<LimitButton
				disabled={
					!online || !state.redirectUri || !googleClientSchema.nullable().safeParse(input).success
				}
				loading={connect.isPending}
				onClick={() => connect.mutate()}
			>
				{t("admin.googleConnect")}
			</LimitButton>
		</TextLimitScope>
	);
}

function StartOver({ state }: { state: GoogleStatus }) {
	const t = useT();
	const online = useOnline();
	const confirm = useConfirm();
	const reset = useAction(
		() =>
			requestNoContent(
				"/api/google/start-over",
				jsonBody("POST", {
					email: state.email,
					linkEmail: state.linkEmail,
					confirmed: true,
				}),
			),
		"all",
	);
	return (
		<>
			<p role="alert">{t("admin.googleMismatch")}</p>
			<Failure error={reset.error} messages={googleMessages} />
			<Button
				variant="danger"
				disabled={!online || state.active}
				loading={reset.isPending}
				onClick={async () => {
					if (
						await confirm({
							title: t("admin.googleStartOver"),
							description: (
								<span className="break-words">
									{t("admin.googleForget", { email: state.email ?? "" })}
								</span>
							),
							confirmLabel: t("admin.googleStartOver"),
							tone: "danger",
						})
					)
						reset.mutate();
				}}
			>
				{t("admin.googleStartOver")}
			</Button>
		</>
	);
}

function StoppedContacts({ state }: { state: GoogleStatus }) {
	const t = useT();
	const { language } = useLanguage();
	if (!state.stoppedContacts?.length) return null;
	return (
		<ul
			aria-label={t("admin.googleStopped", { count: state.stopped })}
			className="divide-y divide-hairline"
		>
			{state.stoppedContacts.map((contact) => {
				const name = contact.name || t("people.unnamed");
				return (
					<li
						key={contact.personId}
						className="flex flex-wrap items-center justify-between gap-2 py-2"
					>
						<div className="min-w-0">
							<Link
								className="font-medium text-brand-700 underline"
								href={`/people/${contact.personId}`}
							>
								{name}
							</Link>
							{contact.googleSyncCleared && <p>{t("admin.googleSyncCleared")}</p>}
							<p>
								{t("admin.googleLastSent", {
									at: timestamp(contact.lastSyncedAt, language),
								})}
							</p>
						</div>
						<SendAgain
							personId={contact.personId}
							name={name}
							resourceName={contact.resourceName}
							disabled={state.active || !state.connected || state.accountMismatch}
						/>
					</li>
				);
			})}
		</ul>
	);
}

function useGooglePanel() {
	const query = useQuery({
		queryKey: queryKeys.googleStatus,
		queryFn: () => request("/api/google/status", googleStatusSchema),
		refetchInterval: (q) => (q.state.data?.active ? 1000 : false),
	});
	const disconnect = useAction(() =>
		request("/api/google/disconnect", z.object({ revoked: z.boolean() }), post),
	);
	return { query, disconnect };
}

type GooglePanel = ReturnType<typeof useGooglePanel>;

function GoogleAccount({
	state,
	disconnect,
}: {
	state: GoogleStatus;
	disconnect: GooglePanel["disconnect"];
}) {
	const t = useT();
	const online = useOnline();
	return (
		<>
			<p>{t("admin.googlePrivacy")}</p>
			{state.redirectUri ? (
				<CopyField label={t("admin.googleRedirect")} value={state.redirectUri} />
			) : (
				<p className="break-words">{t("admin.googlePublic")}</p>
			)}

			{state.connected ? (
				<div className="flex flex-wrap items-center gap-3">
					<Badge>{t("admin.googleConnected")}</Badge>
					<span className="break-all">{state.email}</span>
					<Button
						variant="secondary"
						disabled={!online || state.active}
						loading={disconnect.isPending}
						onClick={() => disconnect.mutate()}
					>
						{t("admin.googleDisconnect")}
					</Button>
				</div>
			) : (
				<>
					{disconnect.data?.revoked === false && (
						<p role="alert">{t("admin.googleRevokeFailed")}</p>
					)}
					<Connect state={state} />
				</>
			)}
			<Failure error={disconnect.error} messages={googleMessages} />
			{state.linkEmail && state.linkEmail !== state.email && (
				<p className="break-words">{t("admin.googleLinkOwner", { email: state.linkEmail })}</p>
			)}
		</>
	);
}

function LastSend({ state }: { state: GoogleStatus }) {
	const t = useT();
	const { language } = useLanguage();
	const { last } = state;
	return (
		<>
			<strong>
				{t(
					state.active
						? "admin.googleRunning"
						: last?.cancelled
							? "admin.googleCancelled"
							: "admin.googleLast",
				)}
			</strong>
			{last ? (
				<>
					<p>{timestamp(last.at, language)}</p>
					<p>
						{t("admin.googleCounts", {
							created: last.created,
							updated: last.updated,
							unchanged: last.unchanged,
							skipped: last.skipped,
							conflicts: last.conflicts,
							failed: last.failed,
						})}
					</p>
					{last.error && (
						<p role="alert">
							{errorText(
								t,
								{ code: last.error, reason: last.reason ?? null, details: {} },
								googleMessages,
							)}{" "}
							{last.httpStatus && `HTTP ${last.httpStatus}`}
						</p>
					)}
				</>
			) : (
				<p>{t("admin.googleNever")}</p>
			)}
		</>
	);
}

function LastReceive({ state }: { state: GoogleStatus }) {
	const t = useT();
	const { language } = useLanguage();
	const { lastReceive } = state;
	const read = lastReceive?.fullReadAt ? lastReceive : state.unlinkedRead;
	return (
		<>
			<strong className="mt-2">{t("admin.googleLastReceive")}</strong>
			{lastReceive ? (
				<>
					<p>{timestamp(lastReceive.at, language)}</p>
					<p>
						{t("admin.googleReceiveCounts", {
							changed: lastReceive.changed,
							deleted: lastReceive.deleted,
							failed: lastReceive.failed,
						})}
					</p>
					{lastReceive.dailyStopped && <p>{t("admin.googleDailyStopped")}</p>}
					{lastReceive.cancelled && <p>{t("admin.googleReceiveCancelled")}</p>}
					{lastReceive.error && (
						<p role="alert">
							{t(
								lastReceive.reason === "google_busy"
									? "admin.googleBusy"
									: lastReceive.error === "rate_limited"
										? "admin.googleQuota"
										: lastReceive.error === "not_configured"
											? "admin.googleReconnect"
											: "admin.googleError",
							)}{" "}
							{lastReceive.httpStatus && `HTTP ${lastReceive.httpStatus}`}
						</p>
					)}
				</>
			) : (
				<p>{t("admin.googleNoReceive")}</p>
			)}
			{read?.fullReadAt && read.unlinked !== undefined && (
				<p>
					{t("admin.googleUnlinked", {
						count: read.unlinked,
						date: timestamp(read.fullReadAt, language),
					})}
				</p>
			)}
		</>
	);
}

function ImportPreview({ state, query }: { state: GoogleStatus; query: GooglePanel["query"] }) {
	const t = useT();
	const { language } = useLanguage();
	const online = useOnline();
	const preview = useAction(() => runGoogleImport(undefined, () => void query.refetch()));
	const pending = state.importPreview;
	return (
		<>
			<Button
				variant="secondary"
				loading={preview.isPending}
				disabled={!online || state.active}
				onClick={() => preview.mutate()}
			>
				{t("admin.preview")}
			</Button>
			<Failure error={preview.error} messages={googleMessages} />
			{preview.data?.cancelled && <p>{t("admin.googlePreviewStopped")}</p>}
			{pending &&
				(pending.count === 0 ? (
					<p>{t("admin.googleImportEmpty", { time: timestamp(pending.at, language) })}</p>
				) : (
					<Link
						className="inline-flex min-h-11 min-w-11 items-center justify-center py-2 text-brand-700 underline"
						href="/export?import=google"
					>
						{t("admin.googleImportReady", {
							count: pending.count,
							at: timestamp(pending.at, language),
						})}
					</Link>
				))}
		</>
	);
}

export function Google() {
	const t = useT();
	const { query, disconnect } = useGooglePanel();
	return (
		<Loaded query={query}>
			{(state) => (
				<>
					<GoogleAccount state={state} disconnect={disconnect} />
					{state.accountMismatch ? (
						<StartOver key={state.email} state={state} />
					) : (
						state.connected && <Selection state={state} />
					)}
					<div aria-live="polite" className="grid gap-1 rounded-xl bg-surface-subtle p-3">
						<LastSend state={state} />
						<LastReceive state={state} />
						{state.connected && !state.accountMismatch && (
							<ImportPreview key={state.email} state={state} query={query} />
						)}
						<p>{t("admin.googleStopped", { count: state.stopped })}</p>
						{state.conflicts > 0 && !state.accountMismatch && (
							<Link
								href="/review?kind=google"
								className="inline-flex min-h-11 items-center text-brand-700 underline"
							>
								{t("admin.googleConflicts", { count: state.conflicts })}
							</Link>
						)}
					</div>
					<StoppedContacts state={state} />
				</>
			)}
		</Loaded>
	);
}
