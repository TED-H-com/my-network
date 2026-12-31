import { type Relationship, relationshipSchema } from "../../../shared/confirm.ts";
import { UPLOAD_LIMIT } from "../../data/uploads.ts";
import { useT } from "../../i18n/index.tsx";
import { Button } from "../../ui/index.ts";
import { LimitButton } from "../../ui/textLimits.tsx";
import type { Batch } from "./batch.ts";
import { RelationshipFields } from "./shared.tsx";
import { Thumbnail } from "./Uploads.tsx";

export function BatchReview({
	batch,
	editable,
	details,
	setDetails,
	remove,
	save,
	restart,
	saving,
	billing,
	fallback,
}: {
	batch: Batch;
	editable: boolean;
	details: Relationship;
	setDetails: (value: Relationship) => void;
	remove: (position: number) => void;
	save: () => void;
	restart: () => void;
	saving: boolean;
	billing: string;
	fallback: number | undefined;
}) {
	const t = useT();
	const { accepted, excluded, queued, failed } = batch;
	const count = accepted.length;
	return (
		<div className="space-y-4 wrap-anywhere">
			<h2 tabIndex={-1} className="text-xl font-semibold" aria-live="polite">
				{count || !queued.length
					? t("capture.review", { count })
					: t("capture.batchSaved", { count: queued.length })}
			</h2>
			{fallback && <p className="text-sm">{t("capture.fallback", { size: fallback })}</p>}
			{excluded.length > 0 && (
				<div className="space-y-2">
					<h3 className="font-semibold">{t("capture.excluded")}</h3>
					<ul className="text-sm space-y-1 text-danger-700">
						{excluded.map(({ position, name, reason }) => (
							<li key={position}>
								{position}. {name} ·{" "}
								{reason === "oversize"
									? t("capture.requestLimit", { size: batch.maxBytes / 1024 / 1024 })
									: t(`capture.${reason}`, { limit: UPLOAD_LIMIT })}
							</li>
						))}
					</ul>
				</div>
			)}
			{queued.length > 0 && (
				<>
					{count > 0 && (
						<h3 className="font-semibold">{t("capture.batchSaved", { count: queued.length })}</h3>
					)}
					<ul className="text-sm">
						{queued.map(({ position, name }) => (
							<li key={position}>
								{position}. {name}
							</li>
						))}
					</ul>
				</>
			)}
			{failed && count > 0 && (
				<p role="alert" className="text-danger-700">
					{t("capture.remaining")}
				</p>
			)}
			{editable ? (
				<fieldset disabled={saving} className="min-w-0 space-y-4">
					<ol className="max-h-96 space-y-2 overflow-y-auto p-1">
						{accepted.map(({ position, item }) => (
							<li key={item.clientKey} className="flex gap-2 items-center">
								<Thumbnail file={item.front} />
								<span className="min-w-0 flex-1 text-sm">
									{position}. {item.front.name}
								</span>
								<Button
									size="sm"
									variant="secondary"
									aria-label={t("common.removeItem", { name: `${position}. ${item.front.name}` })}
									onClick={() => remove(position)}
								>
									{t("common.remove")}
								</Button>
							</li>
						))}
					</ol>
					<p>{t("capture.shared")}</p>
					<RelationshipFields sharedOnly value={details} onChange={setDetails} />
					{count > 0 && (
						<>
							{billing && <p className="text-sm text-ink-secondary">{billing}</p>}
							<LimitButton
								fullWidth
								loading={saving}
								disabled={!relationshipSchema.safeParse(details).success}
								onClick={save}
							>
								{count === 1 ? t("capture.addOne") : t("capture.addMany", { count })}
							</LimitButton>
						</>
					)}
				</fieldset>
			) : (
				<Button fullWidth variant="secondary" onClick={restart}>
					{t("capture.continue")}
				</Button>
			)}
		</div>
	);
}
