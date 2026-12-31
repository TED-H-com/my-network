import { useQueryClient } from "@tanstack/react-query";
import { joinBilingual } from "../../../shared/bilingual.ts";
import { type GoogleSendAgain, googleSendAgainResultSchema } from "../../../shared/google.ts";
import type { PersonDetail } from "../../../shared/model.ts";
import { jsonBody, request } from "../../data/client.ts";
import { googleMessages } from "../../data/errors.ts";
import { refreshFor } from "../../data/events.ts";
import { useT } from "../../i18n/index.tsx";
import { Button, useConfirm } from "../../ui/index.ts";
import { Failure, useAction, useOnline } from "./common.tsx";

const descriptions = {
	resume: "admin.googleResume",
	create: "admin.googleRecreate",
	new: "admin.googleNewContact",
} as const;

function sendAgain(input: GoogleSendAgain) {
	return request("/api/google/send-again", googleSendAgainResultSchema, jsonBody("POST", input));
}

export function SendAgain({
	personId,
	resourceName,
	name,
	disabled,
}: {
	personId: string;
	resourceName: string;
	name: string;
	disabled?: boolean;
}) {
	const t = useT();
	const online = useOnline();
	const confirm = useConfirm();
	const client = useQueryClient();
	const label = t("admin.googleSendAgainFor", { name });
	const action = useAction(async () => {
		const link = { personId, resourceName };
		const { outcome } = await sendAgain({ ...link, preview: true });
		if (
			await confirm({
				title: <span className="[overflow-wrap:anywhere]">{label}</span>,
				description: t(descriptions[outcome]),
				confirmLabel: t("admin.googleSendAgain"),
			})
		) {
			await sendAgain({ ...link, expected: outcome });
			refreshFor(client, { type: "review" });
		}
	}, "none");
	return (
		<>
			<Button
				variant="secondary"
				aria-label={label}
				disabled={!online || disabled}
				loading={action.isPending}
				onClick={() => action.mutate()}
			>
				{t("admin.googleSendAgain")}
			</Button>
			<Failure error={action.error} messages={googleMessages} />
		</>
	);
}

export function StoppedGoogleContact({
	person,
	merged = false,
}: {
	person: PersonDetail;
	merged?: boolean;
}) {
	const t = useT();
	if (!person.googleStoppedResourceName) return null;
	return (
		<div className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-surface-subtle p-3 text-sm">
			<p>
				{t(
					person.googleSyncCleared
						? "admin.googleSyncCleared"
						: merged
							? "admin.googleMergedStopped"
							: "admin.googlePersonStopped",
				)}
			</p>
			<SendAgain
				personId={person.id}
				resourceName={person.googleStoppedResourceName}
				name={joinBilingual(person.name) || person.nickname || t("people.unnamed")}
			/>
		</div>
	);
}
