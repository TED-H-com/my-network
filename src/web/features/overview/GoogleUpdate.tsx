import { useState } from "react";
import { Link } from "wouter";
import { type GoogleValues, googleConflictSchema } from "../../../shared/google.ts";
import type { ReviewItem } from "../../../shared/model.ts";
import type { ReviewAnswer } from "../../../shared/review-answer.ts";
import { useLanguage, useT } from "../../i18n/index.tsx";
import { Button } from "../../ui/index.ts";
import { googleValue } from "./google.ts";

function ReceivedFields({ values }: { values: GoogleValues }) {
	const t = useT();
	const { language } = useLanguage();
	return (
		<dl className="space-y-2 text-sm">
			{(Object.keys(values) as (keyof GoogleValues)[]).map((key) => {
				const value = values[key];
				if (value === undefined) return null;
				return (
					<div key={key}>
						<dt className="font-semibold text-brand-700">{t(`overview.googleFields.${key}`)}</dt>
						<dd className="whitespace-pre-wrap wrap-anywhere">
							{googleValue(value, language, true) || "—"}
						</dd>
					</div>
				);
			})}
		</dl>
	);
}

export function GoogleUpdate({
	item,
	answer,
}: {
	item: ReviewItem;
	answer: (value: ReviewAnswer) => void;
}) {
	const t = useT();
	const { hash, etag, deferred, received, take } = googleConflictSchema.parse(item.payload);
	const update = item.kind === "google_update";
	const preview = received ?? take;
	const [expanded, setExpanded] = useState(false);
	const manual = preview?.manual ?? [];
	return (
		<>
			{take && (
				<Button variant="ghost" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
					{t("overview.googlePreview")}
				</Button>
			)}
			{preview && (received || expanded) && (
				<>
					<p>{t(update ? "overview.googleIncoming" : "overview.googleBoth")}</p>
					<div className="grid min-w-0 gap-3 sm:grid-cols-2">
						{(["before", "after"] as const).map((side) => (
							<div className="min-w-0 rounded-xl bg-surface-subtle p-3" key={side}>
								<strong>
									{t(side === "before" ? "overview.googleBefore" : "overview.googleAfter")}
								</strong>
								<ReceivedFields values={preview[side]} />
							</div>
						))}
					</div>
				</>
			)}
			{preview?.destinations.map(({ value, role }) => (
				<p className="wrap-anywhere" key={value}>
					{role === null
						? t("overview.googlePersonal", { value })
						: t("overview.googleRole", { value, role: role || t("people.unnamed") })}
				</p>
			))}
			{manual.length > 0 && (
				<p>
					{t("overview.googleManual", {
						fields: manual.map((key) => t(`overview.googleFields.${key}`)).join(" · "),
					})}{" "}
					<Link className="text-brand-700 underline" href={`/people/${item.personId}/edit`}>
						{t("overview.googleEdit")}
					</Link>
				</p>
			)}
			<div className="flex flex-wrap gap-2">
				<Button
					variant={update ? "primary" : "secondary"}
					onClick={() =>
						answer({
							action: update ? "google_update" : "google_conflict",
							decision: "take_google",
							hash,
							etag,
						})
					}
				>
					{t("overview.googleTake")}
				</Button>
				{update && (
					<>
						<Button
							variant="secondary"
							onClick={() => answer({ action: "google_update", decision: "keep_mine", hash, etag })}
						>
							{t("overview.googleKeepMine")}
						</Button>
						<Button
							variant="ghost"
							onClick={() => answer({ action: "google_update", decision: "later", hash, etag })}
						>
							{t("overview.googleLater")}
						</Button>
					</>
				)}
			</div>
			{update && deferred && <p role="status">{t("overview.googleDeferred")}</p>}
		</>
	);
}
