import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { type ScheduledStatus, scheduledSettings } from "../../../shared/scheduled-backups.ts";
import { admin, scheduledUrl } from "../../data/admin.ts";
import { errorText } from "../../data/errors.ts";
import { formatMonth } from "../../i18n/format.ts";
import { timestamp, useLanguage, useT } from "../../i18n/index.tsx";
import { Button, Checkbox, Switch, useConfirm } from "../../ui/index.ts";
import { Failure, Loaded, useAction, useOnline, useResultHeading } from "./common.tsx";
import { bytes } from "./logic.ts";
import { SettingButtons, scheduledSettingsKey, useSettingEditor } from "./SettingEditor.tsx";

export function ScheduledBackups() {
	const query = useQuery({
		queryKey: scheduledSettingsKey,
		queryFn: async () => ({ scheduledBackups: await admin.scheduled() }),
	});
	return (
		<Loaded query={query}>
			{({ scheduledBackups }) => (
				<Schedule status={scheduledBackups} refresh={() => void query.refetch()} />
			)}
		</Loaded>
	);
}

type ScheduleAction = "save" | "run" | "remove";

function Schedule({ status, refresh }: { status: ScheduledStatus; refresh: () => void }) {
	const t = useT();
	const { language } = useLanguage();
	const confirm = useConfirm();
	const online = useOnline();
	const fields = scheduledSettings.parse(status);
	const editor = useSettingEditor({
		section: "scheduledBackups",
		snapshot: status,
		fields,
		reason: "scheduled_backups_changed",
		schema: scheduledSettings,
		send: admin.saveSchedule,
		refresh: "settings",
	});
	const { enabled, includePhotos } = editor.value;
	const [base, setBase] = useState(fields);
	const [consent, setAccepted] = useState<boolean>();
	const accepted = enabled && (consent ?? status.enabled);
	// Keep the original pair together while live events refresh the list and status.
	function change(next: typeof fields) {
		if (!editor.dirty) setBase(fields);
		const changed = next.enabled !== fields.enabled || next.includePhotos !== fields.includePhotos;
		editor.change(next, changed ? ["enabled", "includePhotos"] : []);
	}
	const run = useAction(admin.runSchedule);
	const remove = useAction(admin.removeScheduled);
	const busy = editor.isPending || run.isPending || remove.isPending;
	const monthLabel = (period: string) => formatMonth(period, language);
	const heading = useResultHeading(busy, !busy);
	const [action, setAction] = useState<{
		kind: ScheduleAction;
		previous: string | undefined;
	}>();
	function begin(kind: ScheduleAction) {
		setAction({ kind, previous: status.lastAttempt?.at });
	}
	const error =
		action?.kind === "save" ? editor.error : action?.kind === "run" ? run.error : remove.error;
	const last = action?.previous === status.lastAttempt?.at ? undefined : status.lastAttempt;

	async function backUpNow() {
		const current = status.backups.find((item) => item.period === status.currentPeriod);
		if (
			current &&
			!(await confirm({
				title: t("admin.scheduledReplaceTitle"),
				description: t("admin.scheduledReplaceQuestion", {
					month: monthLabel(current.period),
					size: bytes(current.bytes),
					photos: t(current.hasPhotos ? "admin.scheduledHasPhotos" : "admin.scheduledNoPhotos"),
					next: t(
						fields.includePhotos ? "admin.scheduledWithPhotos" : "admin.scheduledWithoutPhotos",
					),
				}),
				confirmLabel: t("admin.scheduledReplace"),
				tone: "danger",
			}))
		)
			return;
		begin("run");
		run.mutate(
			current ? { ...fields, period: current.period, sha256: current.sha256 } : undefined,
			{ onError: refresh },
		);
	}

	return (
		<section
			aria-label={t("admin.scheduled")}
			className="grid grid-cols-1 gap-3 border-t border-hairline pt-4"
		>
			<h3 className="text-lg font-semibold text-ink-primary">{t("admin.scheduled")}</h3>
			{action?.kind === "save" && editor.notice}
			<Switch
				label={t("admin.scheduledEnable")}
				checked={enabled}
				description={editor.hint("enabled", t(status.enabled ? "admin.on" : "admin.off"))}
				disabled={busy}
				onCheckedChange={(value) => {
					change({ enabled: value, includePhotos });
					setAccepted(false);
				}}
			/>
			<Checkbox
				label={t("admin.scheduledPhotos")}
				checked={includePhotos}
				disabled={busy}
				description={editor.hint(
					"includePhotos",
					t(status.includePhotos ? "admin.yes" : "admin.no"),
				)}
				onCheckedChange={(value) => change({ enabled, includePhotos: value })}
			/>
			<Checkbox
				label={t("admin.scheduledConsent")}
				checked={accepted}
				disabled={busy || !enabled}
				onCheckedChange={setAccepted}
			/>
			<div className="flex flex-wrap gap-2">
				<SettingButtons
					editor={editor}
					disabled={busy || (enabled && !accepted)}
					onSave={() => {
						begin("save");
						editor.submit({
							enabled,
							includePhotos,
							retentionAccepted: accepted,
							base: editor.refused ? fields : base,
						});
					}}
					onDiscard={() => {
						editor.reset();
						setAccepted(undefined);
					}}
				/>
				<Button
					variant="secondary"
					loading={run.isPending}
					disabled={!online || busy || editor.dirty || !status.enabled || !accepted}
					onClick={backUpNow}
				>
					{t("admin.scheduledNow")}
				</Button>
			</div>
			<Failure error={busy ? null : error} reload={refresh} />
			<div role="status">
				{last && (
					<p>
						{t(last.outcome === "ok" ? "admin.scheduledOk" : "admin.scheduledFailed", {
							when: timestamp(last.at, language),
							reason:
								last.outcome === "ok"
									? ""
									: last.code === "internal"
										? t(`admin.scheduledReason.${last.reason}`)
										: errorText(t, { code: last.code, reason: last.reason, details: last }),
						})}
					</p>
				)}
				{last && last.removed.length > 0 && (
					<p>
						{t("admin.scheduledRemoved", {
							months: last.removed.map(monthLabel).join(language === "en" ? ", " : "、"),
						})}
					</p>
				)}
			</div>
			<h4 tabIndex={-1} ref={heading} className="font-semibold text-ink-primary">
				{t("admin.scheduledStored")}
			</h4>
			{status.damaged.map((period) => (
				<p className="text-warning-700" key={period}>
					{t("admin.scheduledDamaged", { month: monthLabel(period) })}
				</p>
			))}
			{status.backups.length === 0 ? (
				!status.damaged.length && <p>{t("admin.scheduledEmpty")}</p>
			) : (
				<ul className="divide-y divide-hairline rounded-xl bg-surface-subtle px-3">
					{status.backups.map((backup) => {
						const month = monthLabel(backup.period);
						return (
							<li
								key={backup.period}
								className="flex flex-wrap items-center justify-between gap-2 py-3"
							>
								<div className="grid gap-1">
									<strong className="text-base text-ink-primary">
										{month} · {bytes(backup.bytes)}
									</strong>
									<figure
										className="font-mono"
										aria-label={`SHA-256 ${backup.sha256}`}
										title={backup.sha256}
									>
										SHA-256 {backup.sha256.slice(0, 12)}
									</figure>
									{backup.missingPhotos > 0 && (
										<p className="max-w-prose text-warning-700">
											<span className="block font-semibold">
												{t(
													backup.missingPhotos === 1
														? "admin.scheduledMissingOne"
														: "admin.scheduledMissing",
													{ count: backup.missingPhotos },
												)}
											</span>
											{t("admin.scheduledMissingHint")}
										</p>
									)}
								</div>
								<div className="flex flex-wrap items-center gap-2">
									<a
										className="inline-flex min-h-11 min-w-11 items-center justify-center font-medium text-brand-700 underline"
										download
										href={scheduledUrl(backup.name)}
									>
										{t("admin.scheduledDownload")}
										<span className="sr-only"> {month}</span>
									</a>
									<Button
										variant="ghost"
										className="min-w-11 text-danger-700"
										disabled={!online || busy}
										onClick={async () => {
											if (
												await confirm({
													title: t("admin.scheduledDelete"),
													description: t("admin.scheduledConfirm", { month }),
													confirmLabel: t("admin.scheduledDelete"),
													tone: "danger",
												})
											) {
												begin("remove");
												remove.mutate(backup.name);
											}
										}}
									>
										{t("admin.scheduledDelete")}
										<span className="sr-only"> {month}</span>
									</Button>
								</div>
							</li>
						);
					})}
				</ul>
			)}
			<p>{t("admin.scheduledRestore")}</p>
		</section>
	);
}
