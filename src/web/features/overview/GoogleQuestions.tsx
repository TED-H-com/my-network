import { joinBilingual } from "../../../shared/bilingual.ts";
import type { GoogleValues } from "../../../shared/google.ts";
import type { ReviewItem } from "../../../shared/model.ts";
import { reviewPayloadSchemas } from "../../../shared/review.ts";
import type { ReviewList } from "../../../shared/review-answer.ts";
import { useLanguage, useT } from "../../i18n/index.tsx";
import { Button, useConfirm } from "../../ui/index.ts";
import type { Answer } from "./answer.ts";
import { googleValue } from "./google.ts";

function GoogleFields({ values }: { values: GoogleValues }) {
	const t = useT();
	const { language } = useLanguage();
	return (
		<dl className="space-y-2 text-sm">
			{(
				[
					"name",
					"nickname",
					"organization",
					"phones",
					"emails",
					"addresses",
					"websites",
					"labels",
					"notes",
				] as const
			).map((key) => {
				const value = values[key];
				if (value === undefined) return null;
				return (
					<div key={key}>
						<dt className="font-semibold text-brand-700">{t(`overview.googleFields.${key}`)}</dt>
						<dd className="whitespace-pre-wrap break-words">
							{googleValue(value, language) || "—"}
						</dd>
					</div>
				);
			})}
		</dl>
	);
}

export function GoogleMerged({
	item,
	page,
	answer,
}: {
	item: ReviewItem;
	page: ReviewList;
	answer: Answer;
}) {
	const t = useT();
	const confirm = useConfirm();
	const payload = reviewPayloadSchemas.google_merged.parse(item.payload);
	const person = item.personId ? page.people[item.personId] : null;
	const kept = person && (joinBilingual(person.name) || person.nickname);
	const choose = (decision: "delete" | "keep" | "later") =>
		answer({ action: "google_merged", decision, hash: payload.hash });
	return (
		<>
			<p>
				{t("overview.googleMerged", {
					merged: payload.mergedName || t("people.unnamed"),
					kept: kept || t("people.unnamed"),
				})}
			</p>
			<div className="min-w-0 rounded-xl bg-surface-subtle p-3">
				<strong>{t("overview.googleRemote")}</strong>
				<GoogleFields values={payload.google} />
			</div>
			<div className="flex flex-wrap gap-2">
				<Button
					variant="danger"
					onClick={async () => {
						if (
							await confirm({
								title: t("overview.googleDeleteExtra"),
								description: t("overview.googleConfirmExtra"),
								confirmLabel: t("overview.googleDeleteExtra"),
								tone: "danger",
							})
						)
							choose("delete");
					}}
				>
					{t("overview.googleDeleteExtra")}
				</Button>
				<Button variant="secondary" onClick={() => choose("keep")}>
					{t("overview.googleKeepExtra")}
				</Button>
				<Button variant="ghost" onClick={() => choose("later")}>
					{t("overview.googleLater")}
				</Button>
			</div>
			{payload.deferred && <p role="status">{t("overview.googleDeferred")}</p>}
		</>
	);
}

export function GoogleConflict({ item, answer }: { item: ReviewItem; answer: Answer }) {
	const t = useT();
	const payload = reviewPayloadSchemas.google_conflict.parse(item.payload);

	const choose = (decision: "send_mine" | "keep_google" | "later") => {
		answer({ action: "google_conflict", decision, etag: payload.etag, hash: payload.hash });
	};
	return (
		<>
			<p>{t("overview.googleChoice")}</p>
			<div className="grid min-w-0 gap-3 sm:grid-cols-2">
				{(["mine", "google"] as const).map((side) => (
					<div className="min-w-0 rounded-xl bg-surface-subtle p-3" key={side}>
						<strong>{t(side === "mine" ? "overview.googleMine" : "overview.googleRemote")}</strong>
						<GoogleFields values={payload[side]} />
					</div>
				))}
			</div>
			<div className="flex flex-wrap gap-2">
				<Button onClick={() => choose("send_mine")}>{t("overview.sendMine")}</Button>
				<Button variant="secondary" onClick={() => choose("keep_google")}>
					{t("overview.keepGoogle")}
				</Button>
				<Button variant="ghost" onClick={() => choose("later")}>
					{t("overview.googleLater")}
				</Button>
			</div>
			{payload.deferred && <p role="status">{t("overview.googleDeferred")}</p>}
		</>
	);
}

export function GoogleDeleted({
	item,
	page,
	answer,
}: {
	item: ReviewItem;
	page: ReviewList;
	answer: Answer;
}) {
	const t = useT();
	const { resourceName, mergedWith } = reviewPayloadSchemas.google_deleted.parse(item.payload);
	const other = mergedWith && page.people[mergedWith.personId];
	const choose = (decision: "stop" | "recreate") =>
		answer({ action: "google_deleted", resourceName, decision, mergedWith });
	return (
		<>
			<p className="wrap-anywhere">
				{mergedWith
					? t("overview.googleShared", {
							name: (other && (joinBilingual(other.name) || other.nickname)) || t("people.unnamed"),
						})
					: t("overview.googleDeleted")}
			</p>
			<div className="flex flex-wrap gap-2">
				<Button onClick={() => choose("stop")}>{t("overview.googleStop")}</Button>
				<Button variant="secondary" onClick={() => choose("recreate")}>
					{t("overview.googleRecreate")}
				</Button>
			</div>
		</>
	);
}

export function GoogleReplace({ item, answer }: { item: ReviewItem; answer: Answer }) {
	const t = useT();
	const { resourceName } = reviewPayloadSchemas.google_replace.parse(item.payload);
	const choose = (decision: "replace" | "stop") =>
		answer({ action: "google_replace", resourceName, decision });
	const hint = `replace-${item.id}`;
	return (
		<>
			<p>{t("overview.googleReplaceBody")}</p>
			<div className="space-y-2">
				<p id={hint}>{t("overview.googleReplaceHint")}</p>
				<Button
					className="max-w-full whitespace-normal"
					aria-describedby={hint}
					onClick={() => choose("replace")}
				>
					{t("overview.googleReplace")}
				</Button>
			</div>
			<div className="space-y-2">
				<p id={`${hint}-stop`}>{t("overview.googleReplaceStopHint")}</p>
				<Button
					variant="secondary"
					aria-describedby={`${hint}-stop`}
					onClick={() => choose("stop")}
				>
					{t("overview.googleReplaceStop")}
				</Button>
			</div>
		</>
	);
}
