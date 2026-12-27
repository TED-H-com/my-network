import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Link } from "wouter";
import { type AiLimits, type AiUsage, aiLimitsInputSchema } from "../../../shared/api.ts";
import { admin } from "../../data/admin.ts";
import { queryKeys } from "../../data/keys.ts";
import { timestamp, useLanguage, useT } from "../../i18n/index.tsx";
import { Badge, Button, TextField } from "../../ui/index.ts";
import { Failure, Loaded, Save, useAction } from "./common.tsx";
import { editLimit, type LimitDraft, limitFields, reconcileLimits } from "./logic.ts";

const usageLink = "/settings?section=ai&panel=usage";
const usageKey = [...queryKeys.dashboard, "ai-usage"] as const;

function useUsage() {
	return useQuery({
		queryKey: usageKey,
		queryFn: admin.usage,
		staleTime: 0,
		refetchInterval: 60_000,
	});
}

export function UsageNotice() {
	const { data } = useUsage();
	const t = useT();
	if (!data) return null;
	const states = Object.values(data.state);
	if (states.every((s) => s === "ok")) return null;
	const reached = states.includes("exceeded");
	return (
		<div
			role="status"
			className={`rounded-xl border px-4 py-3 text-sm ${reached ? "bg-danger-50 border-danger-200 text-danger-800" : "bg-warning-50 border-warning-200 text-warning-700"}`}
		>
			{reached
				? t("admin.quotaReached")
				: t("admin.quotaWarning", { percent: data.limits.warningPercent })}{" "}
			<Link className="font-semibold underline" href={usageLink}>
				{t("admin.usageTitle")}
			</Link>
		</div>
	);
}

function Meter({
	label,
	value,
	limit,
	state,
}: {
	label: string;
	value: number;
	limit: number | null;
	state: AiUsage["state"]["calls"];
}) {
	const t = useT();
	const { language } = useLanguage();
	const percent = limit === null ? 0 : limit === 0 ? 100 : Math.min(100, (value / limit) * 100);
	const reached = state === "exceeded";
	return (
		<div className="grid content-start gap-2 rounded-xl bg-surface-subtle p-4">
			<div className="flex flex-wrap justify-between gap-1 font-medium">
				{label}
				{state !== "ok" && (
					<Badge tone={reached ? "danger" : "warning"}>
						{t(reached ? "admin.reached" : "admin.warning")}
					</Badge>
				)}
			</div>
			<div className="tabular-nums">
				<strong className="text-xl text-ink-primary">{value.toLocaleString(language)}</strong> /{" "}
				{limit === null ? t("admin.unlimited") : limit.toLocaleString(language)}
			</div>
			{limit !== null && (
				<div
					className="h-2 overflow-hidden rounded-full bg-surface-muted"
					role="progressbar"
					aria-label={label}
					aria-valuenow={Math.floor(percent)}
				>
					<div
						className={`h-full rounded-full ${reached ? "bg-danger-600" : state === "warning" ? "bg-warning-700" : "bg-brand-500"}`}
						style={{ width: `${percent}%` }}
					/>
				</div>
			)}
		</div>
	);
}

function Limits({ limits }: { limits: AiLimits }) {
	const t = useT();
	const client = useQueryClient();
	const [draft, setDraft] = useState<LimitDraft>({});
	const { form, changed } = reconcileLimits(limits, draft);
	const change = (key: keyof AiLimits, value: string) =>
		setDraft((current) => editLimit(current, limits, key, value));
	const parse = (s: string) => (/^\d+$/.test(s) ? Number(s) : Number.NaN);
	const input = {
		monthlyCalls: form.monthlyCalls === "" ? null : parse(form.monthlyCalls),
		monthlyTokens: form.monthlyTokens === "" ? null : parse(form.monthlyTokens),
		warningPercent: parse(form.warningPercent),
	};
	const valid = aiLimitsInputSchema.safeParse(input).success;
	const save = useAction(() => admin.limits(input), "settings", true);
	function saved(next: AiLimits) {
		// Don't fall back to the old fields during a slow refresh, or replace newer live data.
		client.setQueryData<AiUsage>(usageKey, (data) =>
			data?.limits === limits ? { ...data, limits: next } : undefined,
		);
		setDraft({});
	}
	return (
		<fieldset disabled={save.isPending} className="grid min-w-0 grid-cols-1 gap-3">
			<legend className="mb-2 font-semibold text-ink-primary">{t("admin.editLimits")}</legend>
			<p>{t("admin.quotaHelp")}</p>
			<div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
				{limitFields.map((key) => (
					<TextField
						key={key}
						label={t(`admin.${key}`)}
						inputMode="numeric"
						value={form[key]}
						onValueChange={(value) => change(key, value)}
						hint={
							changed[key] !== undefined && (
								<span role="status" className="text-warning-700">
									{t("admin.limitChanged", { value: changed[key] || t("admin.unlimited") })}
								</span>
							)
						}
					/>
				))}
			</div>
			{!valid && (
				<p role="alert" className="text-danger-700">
					{t("admin.badLimit")}
				</p>
			)}
			<Failure error={save.error} />
			<div className="flex flex-wrap gap-2">
				<Save
					pending={save.isPending}
					disabled={!valid || limitFields.every((k) => input[k] === limits[k])}
					label={t("admin.applyLimits")}
					onClick={() => save.mutate(undefined, { onSuccess: saved })}
				/>
				<Button
					variant="secondary"
					onClick={() => {
						change("monthlyCalls", "");
						change("monthlyTokens", "");
					}}
				>
					{t("admin.clearLimits")}
				</Button>
			</div>
		</fieldset>
	);
}

function Breakdown({ data, history = false }: { data: AiUsage; history?: boolean }) {
	const t = useT();
	const { language } = useLanguage();
	const rows = history ? data.months.toReversed() : data.byPurpose;
	return (
		<table className="w-full table-fixed text-right tabular-nums">
			<thead className="text-xs text-ink-secondary">
				<tr>
					<th className="w-2/5 text-left">{t(history ? "admin.month" : "admin.purpose")}</th>
					<th>{t("admin.calls")}</th>
					<th>{t("admin.tokenCount")}</th>
				</tr>
			</thead>
			<tbody className="divide-y divide-hairline">
				{rows.map((row) => {
					const label = "month" in row ? row.month : t(`admin.purposes.${row.purpose}`);
					return (
						<tr key={label}>
							<th scope="row" className="py-1.5 text-left font-normal">
								{label}
							</th>
							<td>
								{"purpose" in row && row.purpose === "models"
									? t("admin.listings", { n: row.requests })
									: row.calls.toLocaleString(language)}
							</td>
							<td>{(row.inputTokens + row.outputTokens).toLocaleString(language)}</td>
						</tr>
					);
				})}
			</tbody>
		</table>
	);
}

export function UsagePanel() {
	const t = useT();
	const { language } = useLanguage();
	const query = useUsage();
	return (
		<section
			aria-label={t("admin.usageTitle")}
			id="usage"
			className="grid scroll-mt-20 grid-cols-1 gap-4 border-t border-hairline pt-5"
		>
			<h3 className="text-lg font-semibold text-ink-primary">{t("admin.usageTitle")}</h3>
			<Loaded query={query}>
				{(data) => (
					<>
						<p>
							{data.month} · {t("admin.resetsAt", { at: timestamp(data.resetsAt, language) })}
						</p>
						<div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
							<Meter
								label={t("admin.calls")}
								value={data.totals.calls}
								limit={data.limits.monthlyCalls}
								state={data.state.calls}
							/>
							<Meter
								label={t("admin.tokenCount")}
								value={data.totals.inputTokens + data.totals.outputTokens}
								limit={data.limits.monthlyTokens}
								state={data.state.tokens}
							/>
						</div>
						<p>
							{t("admin.tokenSplit", {
								input: data.totals.inputTokens.toLocaleString(language),
								output: data.totals.outputTokens.toLocaleString(language),
							})}
						</p>
						<Limits limits={data.limits} />
						<Breakdown data={data} />
						<details className="border-t border-hairline">
							<summary className="cursor-pointer py-3 font-medium text-brand-700">
								{t("admin.history")}
							</summary>
							<Breakdown data={data} history />
						</details>
					</>
				)}
			</Loaded>
		</section>
	);
}
