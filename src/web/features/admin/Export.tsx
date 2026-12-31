import { useQuery } from "@tanstack/react-query";
import { ArchiveRestore, Contact, Download, FileDown, FileUp, HardDrive } from "lucide-react";
import { type Ref, useEffect, useRef, useState } from "react";
import { Link, useSearch } from "wouter";
import { peopleQueryParams } from "../../../shared/api.ts";
import { usePageHeader } from "../../app/PageHeader.tsx";
import {
	admin,
	exportUrl,
	type Inspection,
	inspectBackup,
	preflightBackup,
	type Report,
	restoreBackup,
	type Upload,
} from "../../data/admin.ts";
import { ApiError } from "../../data/client.ts";
import { queryKeys } from "../../data/keys.ts";
import { timestamp, useLanguage, useT } from "../../i18n/index.tsx";
import {
	Badge,
	Button,
	Checkbox,
	ErrorState,
	Select,
	TextField,
	useConfirm,
} from "../../ui/index.ts";
import { sharedFailure, useUploadFocus } from "../../ui/recoveryFocus.tsx";
import { LimitButton, TextLimitScope } from "../../ui/textLimits.tsx";
import {
	Facts,
	Failure,
	FileField,
	Loaded,
	Panel,
	Save,
	useAction,
	useOnline,
	useResultHeading,
	useStorage,
} from "./common.tsx";
import { GoogleImporter, Importer } from "./Import.tsx";
import { bytes, occupied, pictureStatus, readFilter, uploadError } from "./logic.ts";
import { WalletImport } from "./WalletImport.tsx";

function Contacts() {
	const t = useT();
	const search = useSearch();
	const filter = readFilter(search);
	const [filtered, setFiltered] = useState(!!search);
	const [query, setQuery] = useState(filter.data?.q ?? "");
	const [photos, setPhotos] = useState(false);
	const [archived, setArchived] = useState(filter.data?.status === "archived");
	const online = useOnline();
	const params = filter.data ? peopleQueryParams(filter.data) : new URLSearchParams();
	for (const key of ["q", "cursor", "limit", "status"]) params.delete(key);
	const invalid = filtered && !filter.success;
	return (
		<TextLimitScope>
			<div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
				<Select
					label={t("admin.selection")}
					value={filtered ? "filter" : "all"}
					onValueChange={(value) => setFiltered(value === "filter")}
					options={[
						{ value: "all", label: t("admin.all") },
						{ value: "filter", label: t("admin.filter") },
					]}
				/>
				<Select
					label={t("admin.archive")}
					value={archived ? "archived" : "active"}
					onValueChange={(value) => setArchived(value === "archived")}
					options={[
						{ value: "active", label: t("admin.active") },
						{ value: "archived", label: t("admin.archived") },
					]}
				/>
			</div>
			{invalid ? (
				<ErrorState compact title={t("admin.invalidFilter")} />
			) : (
				filtered &&
				(filter.data?.ids ? (
					<p>{t("admin.selected", { count: filter.data.ids.length })}</p>
				) : (
					<>
						<TextField
							label={t("admin.query")}
							maxLength={200}
							trimForLimit
							value={query}
							onValueChange={setQuery}
						/>
						{!!params.size && (
							<p>{t("admin.additional", { params: decodeURIComponent(params.toString()) })}</p>
						)}
					</>
				))
			)}
			<p>{t("admin.separate")}</p>
			<Checkbox label={t("admin.portraits")} checked={photos} onCheckedChange={setPhotos} />
			<div className="divide-y divide-hairline">
				{(["v3", "v4", "csv", "google", "json"] as const).map((format) => (
					<div key={format} className="flex items-center gap-3 py-3">
						<div className="min-w-0 flex-1">
							<h3 className="font-semibold text-ink-primary">{t(`admin.formats.${format}`)}</h3>
							<p>{t(`admin.hints.${format}`)}</p>
						</div>
						<LimitButton
							className="shrink-0"
							variant="secondary"
							size="sm"
							leadingIcon={Download}
							disabled={invalid || !online}
							aria-label={t("admin.download", { format: t(`admin.formats.${format}`) })}
							onClick={() => {
								location.assign(
									exportUrl(
										format,
										{
											...(filtered ? { ...filter.data, q: query } : {}),
											status: archived ? "archived" : "active",
										},
										photos,
									),
								);
							}}
						>
							{t("admin.get")}
						</LimitButton>
					</div>
				))}
			</div>
		</TextLimitScope>
	);
}
function Backup() {
	const storage = useStorage();
	const check = useAction(preflightBackup, "none");
	const [photos, setPhotos] = useState(true);
	const t = useT();
	const online = useOnline();
	return (
		<>
			<p>{t("admin.contents")}</p>
			<p>{t("admin.encryption")}</p>
			<Checkbox
				checked={photos}
				label={t("admin.pictures")}
				disabled={check.isPending}
				onCheckedChange={(value) => {
					check.reset();
					setPhotos(value);
				}}
			/>
			{!photos && <p className="text-warning-700">{t("admin.noPictures")}</p>}
			<Loaded query={storage}>
				{(s) =>
					s.database.bytes !== null && (
						<p>
							{t("admin.estimate", {
								size: bytes(s.database.bytes + (photos ? s.files.bytes : 0)),
							})}
						</p>
					)
				}
			</Loaded>
			<Button
				disabled={!online}
				leadingIcon={FileDown}
				loading={check.isPending}
				onClick={() =>
					check.mutate(photos, {
						onSuccess: (url) => {
							// Keep the ZIP in the browser's download manager even if the snapshot changes.
							const link = document.createElement("a");
							link.href = url;
							link.download = "";
							link.click();
						},
					})
				}
			>
				{t("admin.zip")}
			</Button>
			<Failure error={check.error} />
		</>
	);
}

function Manifest({
	ref,
	inspection,
	report,
}: {
	ref: Ref<HTMLHeadingElement>;
	inspection: Inspection;
	report?: Report | undefined;
}) {
	const t = useT();
	const { language } = useLanguage();
	const { manifest, expiresAt, upgradeTo } = inspection;
	const counts =
		report?.rows ?? Object.fromEntries(manifest.tables.map((table) => [table.name, table.rows]));
	const pictures = pictureStatus(inspection, report);
	return (
		<>
			<h3 ref={ref} tabIndex={-1} className="scroll-mt-20 font-semibold text-ink-primary">
				{t(report ? "admin.restored" : "admin.manifest")}
			</h3>
			{!report && upgradeTo && (
				<p className="font-medium text-ink-primary [overflow-wrap:anywhere]">
					{t("admin.upgradeBackup", { from: manifest.schemaVersion, to: upgradeTo })}
				</p>
			)}
			<Facts
				rows={[
					[t("admin.created"), timestamp(manifest.createdAt, language)],
					[t("admin.version"), manifest.appVersion],
					[t("admin.schema"), manifest.schemaVersion],
					[t("nav.people"), counts.person ?? 0],
					[t("nav.cards"), counts.card ?? 0],
					[
						t("admin.pictures"),
						t(pictures === null ? "admin.unspecified" : pictures ? "admin.yes" : "admin.no"),
					],
					[t("admin.pictureCount"), manifest.blobs.count],
					[t("admin.missing"), report?.missingBlobs ?? manifest.missingBlobs.length],
				]}
			/>
			{report ? (
				<>
					<p>
						{t("admin.written", { written: report.blobsWritten, skipped: report.blobsSkipped })}
					</p>
					<p>{t(report.aiKeyCleared ? "admin.cleared" : "admin.kept")}</p>
					{report.clearedProfiles && (
						<p role="alert" className="wrap-anywhere">
							{t("admin.clearedProfiles", {
								names: report.clearedProfiles.join(language === "en" ? ", " : "、"),
							})}
						</p>
					)}
					{report.googleCredentialsCleared && <p>{t("admin.googleReconnect")}</p>}
				</>
			) : (
				expiresAt && <p>{t("admin.expires", { when: timestamp(expiresAt, language) })}</p>
			)}
		</>
	);
}

function Restore() {
	const t = useT();
	const confirm = useConfirm();
	const dashboard = useQuery({ queryKey: queryKeys.dashboard, queryFn: admin.dashboard });
	const [file, setFile] = useState<File>();
	const [percent, setPercent] = useState(0);
	const controller = useRef<AbortController | null>(null);
	useEffect(() => () => controller.current?.abort(), []);
	function start(file: File): Upload {
		const abort = new AbortController();
		controller.current = abort;
		setPercent(0);
		return { file, signal: abort.signal, progress: setPercent };
	}
	const inspect = useAction(async () => {
		if (!file) throw new Error(t("admin.chooseZip"));
		return inspectBackup(start(file));
	}, "none");
	const restore = useAction(async () => {
		if (!file || !inspect.data) throw new Error(t("admin.chooseZip"));
		return restoreBackup(start(file), inspect.data);
	}, "all");
	const busy = inspect.isPending || restore.isPending;
	const focus = useUploadFocus(busy);
	const failure = sharedFailure([inspect, restore]);
	const { error } = failure;
	const expired = restore.error instanceof ApiError && restore.error.status === 404;
	const uploading = inspect.isPending || (restore.isPending && inspect.data?.uploadId === null);
	const heading = useResultHeading(restore.data ?? inspect.data);
	if (restore.data && inspect.data)
		return <Manifest ref={heading} inspection={inspect.data} report={restore.data} />;
	return (
		<Loaded query={dashboard}>
			{(data) =>
				occupied(data) && !busy && !error ? (
					<div>
						<Badge tone="warning">{t("admin.occupied")}</Badge>
						<p className="mt-3">{t("admin.emptyOnly")}</p>
					</div>
				) : (
					<>
						<p>{t("admin.emptyOnly")}</p>
						<FileField
							file={file}
							accept=".zip,application/zip"
							label={t("admin.chooseZip")}
							disabled={busy}
							onPick={(next) => {
								setFile(next);
								inspect.reset();
								restore.reset();
							}}
						/>
						{uploading && (
							<div className="grid gap-2">
								<progress
									aria-label={t("admin.upload")}
									max={100}
									value={percent}
									className="w-full"
								/>
								<p>
									{t("admin.upload")} {percent}%
								</p>
								<Button
									variant="secondary"
									onClick={() => {
										focus.onCancel();
										controller.current?.abort();
										if (inspect.isPending) inspect.reset();
										else restore.reset();
									}}
								>
									{t("common.cancel")}
								</Button>
							</div>
						)}
						{(!inspect.data || expired) && (
							<Save
								ref={focus.start}
								pending={inspect.isPending}
								disabled={!file?.size || occupied(data)}
								label={t("admin.inspect")}
								onClick={() => {
									restore.reset();
									inspect.mutate();
								}}
							/>
						)}
						{error && (
							<Failure
								{...failure}
								description={uploadError(error, t)}
								reload={() => {
									restore.reset();
									inspect.reset();
									void dashboard.refetch();
								}}
							/>
						)}
						{inspect.data && !expired && (
							<>
								<Manifest ref={heading} inspection={inspect.data} />
								<Save
									ref={focus.start}
									label={t("admin.restore")}
									pending={restore.isPending}
									disabled={occupied(data)}
									onClick={async () => {
										if (
											await confirm({
												title: t("admin.restore"),
												description: t("admin.restoreHint"),
												tone: "danger",
											})
										)
											restore.mutate();
									}}
								/>
							</>
						)}
					</>
				)
			}
		</Loaded>
	);
}

export default function Export() {
	const t = useT();
	const search = useSearch();
	usePageHeader({ title: t("nav.export") });
	const source = new URLSearchParams(search).get("import");
	if (source === "wallet")
		return (
			<Panel title={t("wallet.title")} icon={FileUp}>
				<WalletImport />
			</Panel>
		);
	if (source === "google")
		return (
			<Panel title={t("admin.import")} icon={FileUp}>
				<GoogleImporter />
			</Panel>
		);
	return (
		<div className="grid grid-cols-1 items-start gap-5 xl:grid-cols-[1.25fr_1fr]">
			<Panel title={t("admin.export")} icon={Contact}>
				<Contacts key={search} />
			</Panel>
			<div className="grid min-w-0 grid-cols-1 gap-5">
				<Panel title={t("admin.backup")} icon={HardDrive}>
					<Backup />
				</Panel>
				<Panel title={t("admin.restore")} icon={ArchiveRestore}>
					<Restore />
				</Panel>
			</div>
			<div className="col-span-full">
				<Panel title={t("admin.import")} icon={FileUp}>
					<Importer />
					<p>
						{t("wallet.entry")}{" "}
						<Link
							className="inline-flex min-h-11 items-center text-brand-700 underline"
							href="/export?import=wallet"
						>
							{t("wallet.title")}
						</Link>
					</p>
				</Panel>
			</div>
		</div>
	);
}
