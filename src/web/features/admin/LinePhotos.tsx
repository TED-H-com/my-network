import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import {
	type LineLinkCode,
	type LineView,
	type LineWebhookStatus,
	lineOutcomes,
} from "../../../shared/line.ts";
import { queryKeys } from "../../data/keys.ts";
import { lineApi } from "../../data/line.ts";
import { useSubmission } from "../../data/submission.ts";
import { timestamp, useLanguage, useT } from "../../i18n/index.tsx";
import { Button, useConfirm } from "../../ui/index.ts";
import { CopyField } from "./Access.tsx";
import { Facts, Failure } from "./common.tsx";
import {
	blockStyle,
	headingStyle,
	UrlReason,
	useLineAction,
	useLineHeading,
} from "./lineActions.tsx";

function Delivery({ status }: { status: LineWebhookStatus }) {
	const t = useT();
	const { language } = useLanguage();
	const { since, lastSignedAt, lastOutcome, counts } = status;
	const rows: [string, number][] = [];
	for (const key of lineOutcomes) {
		const count = counts[key] ?? 0;
		if (count > 0) rows.push([t(`line.outcomes.${key}`), count]);
	}
	return (
		<Facts
			rows={[
				[t("line.since"), timestamp(since, language)],
				[t("line.signed"), lastSignedAt ? timestamp(lastSignedAt, language) : t("line.none")],
				[t("line.last"), lastOutcome ? t(`line.outcomes.${lastOutcome}`) : t("line.none")],
				...rows,
			]}
		/>
	);
}

function Code({
	view,
	status,
	issued,
	create,
}: {
	view: LineView;
	status: LineWebhookStatus | undefined;
	issued: LineLinkCode | undefined;
	create: { isPending: boolean; error: Error | null; mutate: () => void };
}) {
	const t = useT();
	const { language } = useLanguage();
	const waiting = status?.linkCodeExpiresAt;
	const show = issued && waiting === issued.expiresAt;
	const enabled = view.enabled && view.webhook.enabled;
	return (
		<>
			{waiting && (
				<div aria-live="polite" className="grid grid-cols-1 gap-2">
					{show && (
						<>
							<CopyField label={t("line.code")} value={issued.code} />
							<p>{t("line.send", { account: view.bot ? ` (${view.bot.displayName})` : "" })}</p>
						</>
					)}
					<p>{t(show ? "line.expires" : "line.waiting", { time: timestamp(waiting, language) })}</p>
					<p>{t("line.replaceCode")}</p>
				</div>
			)}
			{!enabled && <p>{t("line.enableReceiver")}</p>}
			<Button
				variant="secondary"
				className="sm:justify-self-start"
				disabled={!enabled}
				loading={create.isPending}
				onClick={() => create.mutate()}
			>
				{t(waiting ? "line.newCode" : "line.createCode")}
			</Button>
			<Failure error={create.error} />
		</>
	);
}

export function LinePhotos({ view }: { view: LineView }) {
	const t = useT();
	const confirm = useConfirm();
	const status = useQuery({
		queryKey: [...queryKeys.settings, "line-status"],
		queryFn: lineApi.status,
		staleTime: 0,
	});
	const client = useQueryClient();
	const refresh = useSubmission({
		mutationFn: () => client.invalidateQueries({ queryKey: queryKeys.settings }),
	});
	// The code is shown once, by the tab that asked for it.
	const [issued, setIssued] = useState<LineLinkCode>();
	const create = useLineAction(async () => {
		setIssued(await lineApi.code());
	});
	const unlink = useLineAction(lineApi.unlink);
	const linked = view.webhook.linked;
	const heading = useLineHeading(
		unlink.isPending || refresh.isPending || create.isPending,
		`${linked}:${status.data?.linkCodeExpiresAt ?? ""}`,
	);
	return (
		<div className={blockStyle}>
			<h3 ref={heading} tabIndex={-1} className={headingStyle}>
				{t("line.photos")}
			</h3>
			{view.webhookUrl ? (
				<>
					<CopyField label={t("line.webhookUrl")} value={view.webhookUrl} />
					<p>{t("line.console")}</p>
				</>
			) : (
				<UrlReason reason={view.urlReason} />
			)}
			<p>{t(linked ? "line.linked" : "line.unlinked")}</p>
			{linked ? (
				<Button
					variant="secondary"
					className="sm:justify-self-start"
					loading={unlink.isPending}
					onClick={async () => {
						if (await confirm({ title: t("line.unlinkPhotos"), tone: "danger" })) unlink.mutate();
					}}
				>
					{t("line.unlink")}
				</Button>
			) : (
				<Code view={view} status={status.data} issued={issued} create={create} />
			)}
			<Failure error={unlink.error} />
			<div className="flex flex-wrap items-center justify-between gap-2">
				<h4 className="font-medium text-ink-primary">{t("line.status")}</h4>
				<Button variant="secondary" loading={refresh.isPending} onClick={() => refresh.mutate()}>
					{t("line.refresh")}
				</Button>
			</div>
			<Failure actionError={null} error={status.error} />
			{status.data && <Delivery status={status.data} />}
		</div>
	);
}
