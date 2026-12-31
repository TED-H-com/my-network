import { useQuery } from "@tanstack/react-query";
import { type Ref, useState } from "react";
import { Link } from "wouter";
import {
	type GoogleImportPreview,
	IMPORT_ORGANIZATION_LIMIT,
	type ImportPreview,
	type ImportReport,
	importPreviewRequestSchema,
} from "../../../shared/api.ts";
import { joinBilingual } from "../../../shared/bilingual.ts";
import {
	applyImport,
	previewImport,
	readGooglePreview,
	refreshImportLinks,
	runGoogleImport,
} from "../../data/admin.ts";
import { googleMessages } from "../../data/errors.ts";
import { joinSentences, useT } from "../../i18n/index.tsx";
import { Badge, Button, Card, LoadMore, Select, Switch, useConfirm } from "../../ui/index.ts";
import { OrganizationPicker } from "../people/Fields.tsx";
import { Failure, FileField, Save, useAction, useResultHeading } from "./common.tsx";
import {
	decision,
	importDecision,
	type Match,
	needsDecision,
	type Selections,
} from "./import-decision.ts";

function ReviewRow({
	row,
	choice,
	choose,
	selections,
	select,
}: {
	row: GoogleImportPreview["contacts"][number];
	choice: string;
	choose: (value: string) => void;
	selections: Selections;
	select: (index: number, match: Match) => void;
}) {
	const t = useT();
	const [picker, setPicker] = useState<number>();
	const { summary, position, counts, candidates } = row;
	const name = joinBilingual(summary.name) || t("admin.unnamed");
	const incoming = t("admin.position", { position, name });
	return (
		<Card as="article" padding="sm" className="grid grid-cols-1 gap-4 sm:grid-cols-2">
			<div className="grid min-w-0 content-start gap-1.5">
				<h3 className="text-base font-semibold text-ink-primary">{incoming}</h3>
				{summary.roles.map((role, index) => {
					const source = joinBilingual(role.organization);
					const match = selections[index] ?? role.organizationMatch;
					const department = role.department && joinBilingual(role.department);
					const title = joinBilingual(role.title);
					return (
						// biome-ignore lint/suspicious/noArrayIndexKey: File roles have a fixed order and can be identical.
						<div key={index} className="[overflow-wrap:anywhere]">
							<p>{joinSentences(source, department, title, !role.isCurrent && t("admin.past"))}</p>
							{source && (
								<>
									<p className="text-sm text-ink-secondary">
										{match
											? t("admin.organizationMatch", { name: joinBilingual(match.name) })
											: t("admin.newOrganization", { name: source })}
									</p>
									{summary.roles.length <= IMPORT_ORGANIZATION_LIMIT && (
										<Button variant="secondary" size="sm" onClick={() => setPicker(index)}>
											{t("people.pickOrg")}
										</Button>
									)}
									{selections[index] && (
										<Button size="sm" variant="ghost" onClick={() => select(index, undefined)}>
											{t("admin.resetOrganization")}
										</Button>
									)}
								</>
							)}
						</div>
					);
				})}
				{picker !== undefined && (
					<OrganizationPicker
						close={() => setPicker(undefined)}
						patch={({ organizationId, organization }) =>
							select(picker, { id: organizationId, name: organization })
						}
					/>
				)}
				<p>
					{summary.phone} {summary.email}
				</p>
				<p>
					{t("admin.counts", { roles: counts.roles, contacts: counts.contacts, tags: counts.tags })}
				</p>
				{row.sharedWork && <p>{t("admin.googleSharedWork")}</p>}
				{!!summary.tags?.length && (
					<p className="[overflow-wrap:anywhere]">
						{t("people.tags")} · {summary.tags.join(" · ")}
					</p>
				)}
				<div className="flex flex-wrap gap-2">
					{counts.photo && <Badge>{t("admin.photo")}</Badge>}
					{counts.note && <Badge>{t("admin.note")}</Badge>}
				</div>
				{row.extras.length > 0 && (
					<p>
						{t("admin.extras", {
							values: row.extras.map((item) => `${item.label} · ${item.value}`).join(", "),
						})}
					</p>
				)}
				{row.skipped.length > 0 && (
					<p className="text-warning-700">
						{t("admin.ignored", { values: row.skipped.join(", ") })}
					</p>
				)}
			</div>
			<div className="grid min-w-0 content-start gap-3">
				{row.duplicatePosition !== null && (
					<p className="font-medium text-warning-700">
						{t("admin.peer", { position: row.duplicatePosition })}
					</p>
				)}
				{candidates.length > 0 && (
					<h4 className="font-semibold text-warning-700">{t("admin.duplicates")}</h4>
				)}
				{candidates.map(({ personId, displayName, headline, reasons }, index) => (
					<div className="rounded-lg bg-surface-subtle p-3" key={personId}>
						<strong>{t("admin.match", { index: index + 1, name: displayName })}</strong>
						{headline && (
							<p>
								{joinBilingual(headline.organization)} {joinBilingual(headline.title)}
							</p>
						)}
						<p>{reasons.map((reason) => t(`cards.match.${reason}`)).join(" · ")}</p>
					</div>
				))}
				<Select
					label={t("admin.action", { incoming })}
					value={choice}
					onValueChange={choose}
					options={[
						{ value: "skip", label: t("admin.skip") },
						{ value: "new", label: t("admin.new") },
						...candidates.map((candidate, index) => ({
							value: candidate.personId,
							label: t("admin.merge", { name: candidate.displayName, index: index + 1 }),
						})),
					]}
				/>
			</div>
		</Card>
	);
}

type Preview = ImportPreview | GoogleImportPreview;
function Results({ report, preview }: { report: ImportReport; preview: Preview }) {
	const t = useT();
	const [limit, setLimit] = useState(50);
	const names = new Map(
		preview.contacts.map((row) => [
			row.position,
			joinBilingual(row.summary.name) || t("admin.unnamed"),
		]),
	);
	const links = [...report.created, ...report.merged];
	// A file report exists only in this tab. Refresh visible links on the same
	// person events as the directory, including deletion in another tab.
	const visible = links.slice(0, limit);
	const current = useQuery({
		queryKey: ["people", "import-report", visible],
		queryFn: () => refreshImportLinks(visible),
		initialData: visible,
		staleTime: 0,
		gcTime: 0,
		enabled: visible.length > 0,
	});
	// A failed photo can appear alongside a successfully saved contact.
	const saved = new Set(links.map((row) => row.position));
	return (
		<>
			<p>
				{t("admin.totals", {
					created: report.created.length,
					merged: report.merged.length,
					skipped: report.skipped.length,
					failed: report.failed.length,
				})}
			</p>
			{report.skipped.length > 0 && (
				<p>{t("admin.ignored", { values: report.skipped.join(", ") })}</p>
			)}
			{report.notices?.map(({ position, reason }) => (
				<p key={position} className="text-warning-700">
					{t("admin.position", { position, name: t(`admin.importNotices.${reason}`) })}
				</p>
			))}
			{report.failed.map(({ position, reason }) => (
				<p key={position} className="text-danger-700">
					{t("admin.position", {
						position,
						name:
							reason === "organization_missing"
								? t("admin.organizationMissing")
								: t(saved.has(position) ? "admin.importPhotoFailed" : "admin.importContactFailed"),
					})}
				</p>
			))}
			<Failure error={current.error} />
			<div className="grid grid-cols-1 sm:grid-cols-2" aria-live="polite">
				{current.data.map(({ position, personId }, i) => {
					const action = t(i < report.created.length ? "admin.added" : "admin.changed");
					const name =
						personId === null ? t("admin.deletedLater") : (names.get(position) ?? personId);
					const text = (
						<>
							{action} · {t("admin.position", { position, name })}
						</>
					);
					return personId === null ? (
						<p key={position} className="py-3">
							{text}
						</p>
					) : (
						<Link
							className="min-h-11 py-3 text-brand-700 underline [overflow-wrap:anywhere]"
							key={position}
							href={`/people/${personId}`}
						>
							{text}
						</Link>
					);
				})}
			</div>
			<LoadMore
				autoLoad={false}
				hasMore={limit < links.length}
				onLoadMore={() => setLimit(limit + 50)}
			/>
		</>
	);
}
function Review({
	file,
	preview,
	previewHeading,
	reload,
	setApplying,
}: {
	file?: File;
	preview: Preview;
	previewHeading?: Ref<HTMLHeadingElement>;
	reload: () => void;
	setApplying?: (busy: boolean) => void;
}) {
	const [choices, setChoices] = useState<Record<number, string>>({});
	const [selections, setSelections] = useState<Record<number, Selections>>({});
	const [limit, setLimit] = useState(30);
	const [onlyUndecided, setOnlyUndecided] = useState(false);
	const rows = onlyUndecided ? preview.contacts.filter(needsDecision) : preview.contacts;
	const t = useT();
	const confirm = useConfirm();
	const decisions = preview.contacts.map((row) =>
		importDecision(row, choices[row.position], selections[row.position]),
	);
	const created = decisions.filter((d) => d.action === "new").length;
	const merged = decisions.filter((d) => d.action === "merge").length;
	const apply = useAction(async () => {
		if ("previewId" in preview) return runGoogleImport({ previewId: preview.previewId, decisions });
		if (!file) throw new Error(t("admin.chooseContacts"));
		return {
			report: await applyImport(file, preview, decisions),
			cancelled: false,
			saved: undefined,
		};
	}, "all");
	const reportHeading = useResultHeading(apply.data);
	if (apply.data)
		return (
			<>
				<h3
					ref={reportHeading}
					tabIndex={-1}
					className="scroll-mt-20 font-semibold text-ink-primary"
				>
					{apply.data.cancelled
						? apply.data.saved
							? t("admin.googleImportStopped", { saved: apply.data.saved })
							: t("admin.googleImportStoppedEmpty")
						: t("admin.report")}
				</h3>
				{apply.data.report && <Results report={apply.data.report} preview={preview} />}
			</>
		);
	const pending = t("admin.pending", {
		created,
		merged,
		skipped: decisions.length - created - merged,
	});
	return (
		<>
			{"previewId" in preview ? (
				<p>{t("admin.googleImportHint", { count: preview.contacts.length })}</p>
			) : (
				<>
					<h3 ref={previewHeading} tabIndex={-1} className="scroll-mt-20">
						{t("admin.previewInfo", {
							format: t(`admin.types.${preview.format}`),
							encoding: preview.encoding,
							count: preview.contacts.length,
						})}
					</h3>
					{preview.unmappedColumns.length > 0 && (
						<p className="text-warning-700">
							{t("admin.unmapped", { values: preview.unmappedColumns.join(", ") })}
						</p>
					)}
				</>
			)}
			<p>{t("admin.reviewHint")}</p>
			<fieldset disabled={apply.isPending} className="grid min-w-0 grid-cols-1 gap-3">
				<Switch
					label={t("admin.onlyUndecided")}
					checked={onlyUndecided}
					onCheckedChange={setOnlyUndecided}
				/>
				{rows.slice(0, limit).map((row) => {
					const chosen = decision(row, choices[row.position]);
					return (
						<ReviewRow
							key={row.position}
							row={row}
							selections={selections[row.position] ?? {}}
							select={(index, match) =>
								setSelections({
									...selections,
									[row.position]: { ...selections[row.position], [index]: match },
								})
							}
							choice={chosen.action === "merge" ? chosen.personId : chosen.action}
							choose={(value) => setChoices({ ...choices, [row.position]: value })}
						/>
					);
				})}
				<LoadMore
					autoLoad={false}
					hasMore={limit < rows.length}
					onLoadMore={() => setLimit(limit + 30)}
				/>
			</fieldset>
			<p>{pending}</p>
			<Failure
				error={apply.error}
				reload={reload}
				messages={"previewId" in preview ? googleMessages : {}}
			/>
			<Save
				label={t("admin.apply")}
				pending={apply.isPending}
				onClick={async () => {
					if (await confirm({ title: t("admin.apply"), description: pending })) {
						setApplying?.(true);
						apply.mutate(undefined, { onSettled: () => setApplying?.(false) });
					}
				}}
			/>
		</>
	);
}

export function Importer() {
	const t = useT();
	const [applying, setApplying] = useState(false);
	const [file, setFile] = useState<File>();
	const [encoding, setEncoding] = useState<ImportPreview["encoding"]>();
	const preview = useAction(async () => {
		if (!file) throw new Error(t("admin.chooseContacts"));
		return previewImport(file, encoding);
	}, "none");
	const previewHeading = useResultHeading(preview.data);
	return (
		<>
			<p>{t("admin.limits")}</p>
			<fieldset
				className="grid min-w-0 grid-cols-1 gap-4 sm:grid-cols-2"
				disabled={preview.isPending || applying}
			>
				<FileField
					label={t("admin.chooseContacts")}
					file={file}
					accept=".vcf,.vcard,.csv,text/vcard,text/csv"
					onPick={(next) => {
						setFile(next);
						preview.reset();
					}}
				/>
				<Select
					label={t("admin.encoding")}
					hint={t("admin.garbled")}
					value={encoding ?? ""}
					onValueChange={(value) => {
						setEncoding(value ? (value as ImportPreview["encoding"]) : undefined);
						preview.reset();
					}}
					options={[
						{ value: "", label: t("admin.auto") },
						...importPreviewRequestSchema.shape.encoding
							.unwrap()
							.options.map((value) => ({ value, label: value.toUpperCase() })),
					]}
				/>
			</fieldset>
			<Failure error={preview.error} />
			{!preview.data && (
				<Save
					pending={preview.isPending}
					disabled={!file?.size}
					label={t("admin.preview")}
					onClick={() => preview.mutate()}
				/>
			)}
			{file && preview.data && (
				<Review
					setApplying={setApplying}
					file={file}
					preview={preview.data}
					previewHeading={previewHeading}
					reload={() => preview.mutate()}
				/>
			)}
		</>
	);
}

export function GoogleImporter() {
	const t = useT();
	const preview = useQuery({
		queryKey: ["google-import"],
		queryFn: readGooglePreview,
		gcTime: 0,
		staleTime: "static",
		retry: false,
		refetchOnMount: false,
	});

	return (
		<>
			<Link className="text-brand-700 underline" href="/settings?section=google">
				{t("admin.google")}
			</Link>
			<Failure actionError={null} error={preview.error} messages={googleMessages} />
			{preview.isPending && <p>{t("admin.googleRunning")}</p>}
			{preview.data && (
				<Review
					key={preview.data.previewId}
					preview={preview.data}
					reload={() => void preview.refetch()}
				/>
			)}
		</>
	);
}
