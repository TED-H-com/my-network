import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Link, useSearch } from "wouter";
import { z } from "zod";
import {
	type GoogleOptions,
	type GoogleStatus,
	googleClientSchema,
	googleOptionsSchema,
	googleStatusSchema,
} from "../../../shared/google.ts";
import { jsonBody, request, requestNoContent } from "../../data/client.ts";
import { queryKeys } from "../../data/keys.ts";
import { peopleApi } from "../../data/people.ts";
import { timestamp, useLanguage, useT } from "../../i18n/index.tsx";
import { Badge, Button, Checkbox, TextField, useConfirm } from "../../ui/index.ts";
import { CopyField } from "./Access.tsx";
import { Failure, Loaded, Save, useAction, useOnline } from "./common.tsx";
import { SendAgain } from "./SendAgain.tsx";

const post = { method: "POST" };
function Connect({ state }: { state: GoogleStatus }) {
	const t = useT();
	const online = useOnline();
	const authorization = new URLSearchParams(useSearch()).get("authorization");
	const [clientId, setId] = useState("");
	const [clientSecret, setSecret] = useState("");
	const input = state.configured && !clientId && !clientSecret ? null : { clientId, clientSecret };
	const connect = useAction(async () => {
		const { url } = await request(
			"/api/google/start",
			z.object({ url: z.string() }),
			jsonBody("POST", input),
		);
		setId("");
		setSecret("");
		window.location.assign(url);
	}, "none");
	return (
		<>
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
				value={clientId}
				onValueChange={setId}
			/>
			<TextField
				type="password"
				autoComplete="new-password"
				label={t("admin.googleSecret")}
				disabled={connect.isPending}
				value={clientSecret}
				onValueChange={setSecret}
			/>
			<Failure error={connect.error} description={t("admin.googleDenied")} />
			<Button
				disabled={
					!online || !state.redirectUri || !googleClientSchema.nullable().safeParse(input).success
				}
				loading={connect.isPending}
				onClick={() => connect.mutate()}
			>
				{t("admin.googleConnect")}
			</Button>
		</>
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
			<Failure error={reset.error} description={t("admin.googleError")} />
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

function Selection({ state }: { state: GoogleStatus }) {
	const t = useT();
	const online = useOnline();
	const confirm = useConfirm();
	const [draft, setDraft] = useState<GoogleOptions>();
	const options = draft ?? state.options;
	const ids = options.tagIds;
	const tags = useQuery({
		queryKey: queryKeys.tags,
		queryFn: peopleApi.tags,
		enabled: ids !== null,
	});
	const save = useAction(
		() => request("/api/google/options", googleOptionsSchema, jsonBody("PUT", options)),
		"settings",
		true,
	);
	const send = useAction(() =>
		request(
			`/api/google/send${state.pending ? "?retry=confirmed" : ""}`,
			z.object({ id: z.string() }),
			post,
		),
	);
	const receive = useAction(() =>
		request("/api/google/receive", z.object({ id: z.string() }), post),
	);
	const cancel = useAction(() => requestNoContent("/api/google/cancel", post));
	return (
		<>
			<fieldset disabled={state.active || save.isPending} className="grid min-w-0 gap-3">
				<legend className="mb-2 font-semibold">{t("admin.googleSelect")}</legend>
				<Checkbox
					label={t("admin.googleEveryone")}
					checked={ids === null}
					onCheckedChange={(all) => setDraft({ ...options, tagIds: all ? null : [] })}
				/>
				{ids && (
					<>
						<p>{t("admin.googleTagHelp")}</p>
						<Loaded query={tags}>
							{({ items }) => (
								<div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
									{items.map((tag) => (
										<Checkbox
											key={tag.id}
											label={tag.name}
											checked={ids.includes(tag.id)}
											onCheckedChange={(checked) =>
												setDraft({
													...options,
													tagIds: checked ? [...ids, tag.id] : ids.filter((id) => id !== tag.id),
												})
											}
										/>
									))}
								</div>
							)}
						</Loaded>
					</>
				)}
				<Checkbox
					label={t("admin.googleDaily")}
					checked={options.daily}
					onCheckedChange={(daily) => setDraft({ ...options, daily })}
				/>
				{draft && (
					<Save
						disabled={ids?.length === 0}
						pending={save.isPending}
						onClick={() => save.mutate(undefined, { onSuccess: () => setDraft(undefined) })}
					/>
				)}
			</fieldset>
			<Failure
				error={save.error ?? send.error ?? receive.error ?? cancel.error}
				description={t("admin.googleError")}
			/>
			{state.active ? (
				<Button
					variant="secondary"
					disabled={!online}
					loading={cancel.isPending}
					onClick={() => cancel.mutate()}
				>
					{t("admin.googleCancel")}
				</Button>
			) : (
				<>
					<Button
						variant="secondary"
						disabled={!online || !!draft || save.isPending || send.isPending}
						loading={receive.isPending}
						onClick={() => receive.mutate()}
					>
						{t("admin.googleReceive")}
					</Button>
					{state.pending > 0 && (
						<p role="alert">{t("admin.googlePending", { count: state.pending })}</p>
					)}
					<Button
						disabled={!online || !!draft || save.isPending || receive.isPending}
						loading={send.isPending}
						onClick={async () => {
							if (
								!state.pending ||
								(await confirm({
									title: t("admin.googleSend"),
									description: t("admin.googlePending", { count: state.pending }),
								}))
							)
								send.mutate();
						}}
					>
						{t("admin.googleSend")}
					</Button>
				</>
			)}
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

export function Google() {
	const t = useT();
	const { language } = useLanguage();
	const online = useOnline();
	const query = useQuery({
		queryKey: queryKeys.googleStatus,
		queryFn: () => request("/api/google/status", googleStatusSchema),
		refetchInterval: (q) => (q.state.data?.active ? 1000 : false),
	});
	const disconnect = useAction(() =>
		request("/api/google/disconnect", z.object({ revoked: z.boolean() }), post),
	);
	return (
		<Loaded query={query}>
			{(state) => {
				const { last, lastReceive } = state;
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
						<Failure error={disconnect.error} description={t("admin.googleError")} />
						{state.linkEmail && state.linkEmail !== state.email && (
							<p className="break-words">
								{t("admin.googleLinkOwner", { email: state.linkEmail })}
							</p>
						)}
						{state.accountMismatch ? (
							<StartOver key={state.email} state={state} />
						) : (
							state.connected && <Selection state={state} />
						)}
						<div aria-live="polite" className="grid gap-1 rounded-xl bg-surface-subtle p-3">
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
											{t(
												last.reason === "google_busy"
													? "admin.googleBusy"
													: last.error === "rate_limited"
														? "admin.googleQuota"
														: last.error === "not_configured"
															? "admin.googleReconnect"
															: last.error === "not_found"
																? "admin.googleMissing"
																: "admin.googleError",
											)}{" "}
											{last.httpStatus && `HTTP ${last.httpStatus}`}
										</p>
									)}
								</>
							) : (
								<p>{t("admin.googleNever")}</p>
							)}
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
									{lastReceive.fullReadAt && lastReceive.unlinked !== undefined && (
										<p>
											{t("admin.googleUnlinked", {
												count: lastReceive.unlinked,
												date: timestamp(lastReceive.fullReadAt, language),
											})}
										</p>
									)}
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
							<p>{t("admin.googleStopped", { count: state.stopped })}</p>
							{state.conflicts > 0 && !state.accountMismatch && (
								<Link href="/review?kind=google" className="text-brand-700 underline">
									{t("admin.googleConflicts", { count: state.conflicts })}
								</Link>
							)}
						</div>
						<StoppedContacts state={state} />
					</>
				);
			}}
		</Loaded>
	);
}
