import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import type { LineView } from "../../../shared/line.ts";
import { queryKeys } from "../../data/keys.ts";
import { lineApi } from "../../data/line.ts";
import { useT } from "../../i18n/index.tsx";
import { LinkLineDialog, type PendingIdentity } from "../../pages/LiffLinkDialog.tsx";
import { Button, useConfirm } from "../../ui/index.ts";
import { CopyField } from "./Access.tsx";
import { Facts, Failure, useOnline } from "./common.tsx";
import {
	blockStyle,
	headingStyle,
	UrlReason,
	useLineAction,
	useLineHeading,
} from "./lineActions.tsx";

export function LineLogin({ view }: { view: LineView }) {
	const t = useT();
	const confirm = useConfirm();
	const client = useQueryClient();
	const online = useOnline();
	const { linked, liffId, loginChannelId } = view.liff;
	const pending = useQuery({
		queryKey: [...queryKeys.settings, "line-pending", loginChannelId, liffId],
		queryFn: lineApi.pending,
		enabled: !linked,
		staleTime: 0,
	});
	const [entry, open] = useState<PendingIdentity>();
	const unlink = useLineAction(lineApi.unlinkLogin);
	const heading = useLineHeading(unlink.isPending, linked);
	const identity = pending.data?.pending ? pending.data : null;
	return (
		<div className={blockStyle}>
			<h3 ref={heading} tabIndex={-1} className={headingStyle}>
				{t("line.login")}
			</h3>
			{view.liffEndpointUrl ? (
				<>
					<CopyField label={t("line.endpoint")} value={view.liffEndpointUrl} />
					<p>{t("line.scope")}</p>
				</>
			) : (
				<UrlReason reason={view.urlReason} />
			)}
			<Facts
				rows={[
					[
						t("line.address"),
						<span key="address" className="select-all">
							https://liff.line.me/{liffId}
						</span>,
					],
				]}
			/>
			{linked ? (
				<>
					<p>{t("line.loginLinked")}</p>
					<Button
						className="sm:justify-self-start"
						variant="secondary"
						loading={unlink.isPending}
						onClick={async () => {
							if (await confirm({ title: t("line.unlinkLogin"), tone: "danger" })) unlink.mutate();
						}}
					>
						{t("line.unlink")}
					</Button>
				</>
			) : (
				<>
					<p>{t("line.loginHelp")}</p>
					<Failure actionError={null} error={pending.error} />
					{identity && (
						<>
							<p>
								{t("line.pending")} · <bdi>{identity.name}</bdi>
							</p>
							<Button className="sm:justify-self-start" onClick={() => open(identity)}>
								{t("line.link")}
							</Button>
						</>
					)}
				</>
			)}
			<Failure error={unlink.error} />
			{entry && (
				<LinkLineDialog
					entry={entry}
					disabled={!online}
					onClose={() => {
						open(undefined);
						void client.invalidateQueries({ queryKey: queryKeys.settings });
					}}
				/>
			)}
		</div>
	);
}
