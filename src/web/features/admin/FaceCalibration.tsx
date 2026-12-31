import { useQuery } from "@tanstack/react-query";
import { calibrationRule, type FaceCalibration, type FaceSettings } from "../../../shared/api.ts";
import { admin } from "../../data/admin.ts";
import { queryKeys } from "../../data/keys.ts";
import { useT } from "../../i18n/index.tsx";
import { Button } from "../../ui/index.ts";
import { sharedFailure } from "../../ui/recoveryFocus.tsx";
import { Failure, useAction, useOnline } from "./common.tsx";

function scores(group: FaceCalibration["same"]) {
	return [group.min, group.median, group.max].map((value) => value?.toFixed(3) ?? "—").join(" / ");
}

function PairTable({ report }: { report: FaceCalibration }) {
	const t = useT();
	const { same, different, sample, differentTotal } = report;
	return (
		<>
			<p>{t("admin.calibration.people", { count: report.peopleWithMultipleFaces })}</p>
			<div className="rounded-xl bg-surface-subtle p-3 tabular-nums">
				<p className="font-medium text-ink-primary">{t("admin.calibration.distribution")}</p>
				<p>
					{t("admin.calibration.same", { count: same.count })} · {scores(same)}
				</p>
				<p>
					{t("admin.calibration.different", { count: different.count, total: differentTotal })} ·{" "}
					{scores(different)}
				</p>
			</div>
			<p>{sample ? t("admin.calibration.sample", sample) : t("admin.calibration.all")}</p>
			<p>{t("admin.calibration.explain")}</p>
			<div className="max-h-64 overflow-auto rounded-xl border border-hairline">
				<table className="w-full table-fixed text-right tabular-nums">
					<thead className="sticky top-0 bg-surface-subtle text-ink-primary">
						<tr>
							{(["threshold", "missed", "falseMatches"] as const).map((key) => (
								<th key={key} scope="col" className="px-2 py-2 font-medium">
									{t(`admin.calibration.${key}`)}
								</th>
							))}
						</tr>
					</thead>
					<tbody className="divide-y divide-hairline">
						{report.rows.map((row) => (
							<tr
								key={row.threshold}
								className={
									row.threshold === report.suggestion?.suggestThreshold ||
									row.threshold === report.suggestion?.strongThreshold
										? "bg-surface-tint text-brand-700"
										: ""
								}
							>
								<th className="px-2 py-1 font-medium" scope="row">
									{row.threshold.toFixed(2)}
								</th>
								<td className="px-2">{row.missed}</td>
								<td className="px-2">{row.falseMatches}</td>
							</tr>
						))}
					</tbody>
				</table>
			</div>
		</>
	);
}

export function FaceCalibrationPanel({
	current,
	saving,
	apply,
}: {
	current: FaceSettings;
	saving: boolean;
	apply: (values: FaceSettings) => void;
}) {
	const t = useT();
	const online = useOnline();
	const start = useAction(admin.measureFaces, "none");
	const id = start.data?.id;
	const status = useQuery({
		queryKey: [...queryKeys.settings, "calibration", id],
		queryFn: () => admin.calibration(id ?? ""),
		enabled: !!id,
		initialData: start.data,
		refetchInterval: (query) => {
			const state = query.state.data?.status;
			return state === "queued" || state === "running" ? 500 : false;
		},
	});
	const job = status.data;
	const busy = job?.status === "queued" || job?.status === "running";
	const cancel = useAction(admin.cancelCalibration);
	const report = job?.report;
	const suggestion = report?.suggestion;
	return (
		<div className="grid min-w-0 grid-cols-1 gap-3 border-t border-hairline pt-4">
			<p>{t("admin.calibration.local")}</p>
			<Button
				variant="secondary"
				className="sm:justify-self-start"
				loading={start.isPending}
				disabled={!online || (busy && !status.error) || saving}
				onClick={() => {
					cancel.reset();
					start.mutate();
				}}
			>
				{t("admin.calibration.start")}
			</Button>
			<Failure {...sharedFailure([start, cancel], status.error)} />
			{busy && (
				<div className="flex items-center gap-3">
					<progress
						className="min-w-0 flex-1"
						aria-label={t("admin.calibration.start")}
						value={job.progress}
						max={1}
					/>
					{Math.floor(job.progress * 100)}%
					<Button
						variant="ghost"
						disabled={!online}
						loading={cancel.isPending}
						onClick={() => cancel.mutate(job.id)}
					>
						{t("common.cancel")}
					</Button>
				</div>
			)}
			{job?.status === "failed" && <p role="alert">{t("admin.calibration.failed")}</p>}
			{job?.status === "cancelled" && <p role="status">{t("admin.calibration.cancelled")}</p>}
			{report && (
				<>
					<PairTable report={report} />
					<p>{t("admin.calibration.current", current)}</p>
					{report.reason && (
						<p role="status">{t(`admin.calibration.${report.reason}`, calibrationRule)}</p>
					)}
					{suggestion && (
						<>
							<p>{t("admin.calibration.rule", calibrationRule)}</p>
							<p className="font-medium text-ink-primary">
								{t("admin.calibration.suggested", suggestion)}
							</p>
							<Button
								className="sm:justify-self-start"
								disabled={
									!online ||
									saving ||
									(suggestion.suggestThreshold === current.suggestThreshold &&
										suggestion.strongThreshold === current.strongThreshold)
								}
								onClick={() => apply(suggestion)}
							>
								{t("admin.calibration.apply")}
							</Button>
						</>
					)}
				</>
			)}
		</div>
	);
}
