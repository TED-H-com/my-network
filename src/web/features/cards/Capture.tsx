import { useQueryClient } from "@tanstack/react-query";
import { Camera, CheckCircle2, ImagePlus, ScanLine, UserRound } from "lucide-react";
import {
	useContext,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import { useLocation } from "wouter";
import type { StorageInfo } from "../../../shared/api.ts";
import {
	emptyRelationship,
	type Relationship,
	relationshipSchema,
} from "../../../shared/confirm.ts";
import { localDate } from "../../../shared/ids.ts";
import type { PersonSummary } from "../../../shared/model.ts";
import { ActiveCapture } from "../../app/ActiveCapture.ts";
import { useLeaveGuard } from "../../app/NavigationGuard.tsx";
import { usePageHeader } from "../../app/PageHeader.tsx";
import { admin } from "../../data/admin.ts";
import { queryKeys } from "../../data/keys.ts";
import { useSubmission } from "../../data/submission.ts";
import {
	prepareUpload,
	QueueFull,
	UPLOAD_LIMIT,
	type Upload,
	type UploadReceipt,
	unsentCount,
	uploads,
} from "../../data/uploads.ts";
import { useT } from "../../i18n/index.tsx";
import { useFocusOnChange } from "../../ui/focus.ts";
import { Button, Card, cx, Dialog, ErrorState, useConfirm } from "../../ui/index.ts";
import { Alert } from "../../ui/recoveryFocus.tsx";
import { LimitButton, TextLimitScope } from "../../ui/textLimits.tsx";
import { BatchReview } from "./BatchReview.tsx";
import { Burst } from "./Burst.tsx";
import { type Batch, carriedDetails, queueFronts, reviewFronts, withDetails } from "./batch.ts";
import { RelationshipFields, useOnline, useProvider } from "./shared.tsx";
import { UploadBridge, UploadStatus } from "./Uploads.tsx";
import { readablePhoto, useFronts } from "./useFronts.ts";

const STORAGE_TIMEOUT_MS = 5000;
const steps = ["front", "back", "portrait", "relationship"] as const;
type Picture = Exclude<(typeof steps)[number], "relationship">;

function Photo({
	kind,
	file,
	onPick,
}: {
	kind: Picture;
	file: File | undefined;
	onPick: (file: File) => void;
}) {
	const t = useT();
	const [desktop, setDesktop] = useState(
		() => matchMedia("(pointer: fine), (min-width: 1024px)").matches,
	);
	useEffect(() => {
		const media = matchMedia("(pointer: fine), (min-width: 1024px)");
		const update = () => setDesktop(media.matches);
		media.addEventListener("change", update);
		return () => media.removeEventListener("change", update);
	}, []);
	const camera = useRef<HTMLInputElement>(null);
	const library = useRef<HTMLInputElement>(null);
	const [source, setSource] = useState("");
	const [invalid, setInvalid] = useState(false);
	useEffect(() => {
		if (!file) return;
		const url = URL.createObjectURL(file);
		setSource(url);
		setInvalid(false);
		return () => URL.revokeObjectURL(url);
	}, [file]);
	const Icon = kind === "portrait" ? UserRound : ScanLine;
	const side = t(`capture.${kind}`);
	const hint = desktop
		? t(kind === "portrait" ? "capture.dropPortrait" : "capture.drop")
		: kind === "front" && t("capture.frontHint");
	const preview = source && !invalid;
	return (
		<>
			{kind === "portrait" && (
				<p className="text-sm leading-relaxed text-ink-secondary">{t("capture.hint")}</p>
			)}
			<button
				type="button"
				aria-label={!preview && hint ? t("capture.zoneName", { hint, side }) : side}
				onClick={() => library.current?.click()}
				onDragOver={(event) => event.preventDefault()}
				onDrop={(event) => {
					if (event.dataTransfer.files.length !== 1) return;
					event.preventDefault();
					const first = event.dataTransfer.files[0];
					if (first) onPick(first);
				}}
				className="aspect-[5/3] w-full rounded-xl bg-surface-subtle border border-dashed border-control-border grid place-items-center overflow-hidden"
			>
				{preview ? (
					<img
						alt={side}
						src={source}
						onError={() => setInvalid(true)}
						className="w-full h-full min-h-0 min-w-0 object-contain"
					/>
				) : (
					<span className="grid justify-items-center text-center gap-3 px-3 text-sm text-ink-secondary">
						<Icon size={52} className="text-brand-500" strokeWidth={1.3} />
						{hint}
					</span>
				)}
			</button>
			{invalid && (
				<p role="alert" className="text-danger-700">
					{t("capture.invalid")}
				</p>
			)}
			{[camera, library].map((ref, index) => (
				<input
					key={index === 0 ? "camera" : "library"}
					ref={ref}
					type="file"
					accept="image/*"
					capture={index === 0 ? "environment" : undefined}
					aria-label={index === 0 ? t("capture.photo") : t("capture.library")}
					className="hidden"
					onChange={(e) => {
						const selected = e.target.files?.[0];
						if (selected) onPick(selected);
						e.target.value = "";
					}}
				/>
			))}
			<div className={cx("grid gap-2", file && "min-[380px]:grid-cols-2")}>
				<Button
					size="lg"
					leadingIcon={Camera}
					variant={file || desktop ? "secondary" : "primary"}
					onClick={() => camera.current?.click()}
				>
					{file ? t("capture.retake") : t("capture.photo")}
				</Button>
				<Button
					size="lg"
					leadingIcon={ImagePlus}
					className={desktop ? "order-first" : ""}
					variant={desktop && !file ? "primary" : "secondary"}
					onClick={() => library.current?.click()}
				>
					{t(desktop ? "admin.chooseFile" : "capture.library")}
				</Button>
			</div>
		</>
	);
}

function initialDetails() {
	return {
		...emptyRelationship(),
		receivedDate: localDate(Intl.DateTimeFormat().resolvedOptions().timeZone, new Date()),
	};
}

function useCapture() {
	const t = useT();
	const provider = useProvider();
	const confirm = useConfirm();
	const client = useQueryClient();
	const [index, setIndex] = useState(0);
	const [files, setFiles] = useState<Partial<Record<Picture, File>>>({});
	const [relationship, setRelationship] = useState<Relationship>(initialDetails);
	const [introducer, setIntroducer] = useState<PersonSummary | null>(null);
	const [saved, setSaved] = useState<Relationship>();
	const [carried, setCarried] = useState(false);
	const [receipt, setReceipt] = useState<UploadReceipt>();
	const [selection, setBatch] = useState<Batch>();
	const batch = selection && { source: selection, reviewed: withDetails(selection, relationship) };
	const reviewed = batch?.reviewed;
	const [fallback, setFallback] = useState<number>();
	const step = steps[index] ?? "front";
	const enqueue = useSubmission({
		networkMode: "always",
		gcTime: 0,
		mutationFn: async (item: Upload) => {
			const result = { clientKey: item.clientKey, id: "" };
			await uploads.add(item, result);
			return result;
		},
		onSuccess: (result, item) => {
			setReceipt(result);
			setFiles({});
			// Use the actual submission, including a skipped meeting or a storage retry.
			setSaved(carriedDetails(item.relationship));
		},
	});
	const many = useSubmission({
		networkMode: "always",
		gcTime: 0,
		mutationFn: (selection: Batch) => queueFronts(selection, relationship, uploads),
		onSuccess: (result, before) => {
			if (result.queued.length > before.queued.length) setSaved(carriedDetails(relationship));
			setBatch(result);
		},
	});
	const review = useSubmission({
		networkMode: "always",
		gcTime: 0,
		mutationFn: async ({
			selection,
			controller,
		}: {
			selection: File[];
			controller: AbortController;
		}) => {
			const queryKey = [...queryKeys.settings, "storage"];
			const { signal } = controller;
			const settings = navigator.onLine
				? await admin
						.storage({ signal: AbortSignal.any([signal, AbortSignal.timeout(STORAGE_TIMEOUT_MS)]) })
						.then((result) => client.setQueryData<StorageInfo>(queryKey, result))
						.catch(() => undefined)
				: client.getQueryData<StorageInfo>(queryKey);
			const defaultMiB = 25;
			setFallback(settings ? undefined : defaultMiB);
			return reviewFronts(
				selection,
				await unsentCount(),
				settings?.maxUploadBytes ?? defaultMiB * 1024 * 1024,
				readablePhoto,
				signal,
			);
		},
		onSuccess: setBatch,
	});
	// Shots queued by the open continuous session. Undefined while that mode is closed.
	const [shots, setShots] = useState<number>();
	const [shooting, setShooting] = useState(false);
	const saving = enqueue.isPending || many.isPending || shooting;
	const dirty = review.isPending || !!files.front || !!selection?.accepted.length;
	const navigation = useLeaveGuard(dirty, saving);
	function restart() {
		setShots(undefined);
		enqueue.reset();
		many.reset();
		review.reset();
		setIndex(0);
		setFiles({});
		setReceipt(undefined);
		setBatch(undefined);
		setCarried(!!(saved?.occasion || saved?.receivedDate));
		setRelationship(saved ?? initialDetails());
		setIntroducer(null);
	}
	async function select(selection: File[], multiple = false) {
		const first = selection[0];
		if (!first || saving || review.isPending) return;
		const single = !multiple && selection.length === 1 && first.type.startsWith("image/");
		if (
			dirty &&
			!(await confirm({
				title: t("capture.replaceSelection"),
				description: t("capture.replaceHint"),
				tone: "danger",
			}))
		)
			return;
		// A first paste on a clean front respects an explicit Clear. Only a replacement
		// or a completed flow, continuous shots included, starts a fresh card.
		if (dirty || receipt || batch || shots) restart();
		else setShots(undefined);
		if (single) setFiles({ front: first });
		else {
			setCarried(false);
			setRelationship(emptyRelationship());
			// Release the original File[] once review owns only the accepted fronts.
			review.mutate(
				{ selection, controller: new AbortController() },
				{ onSettled: () => review.reset() },
			);
		}
	}
	useFronts(select);
	// `after` runs when everything was queued, `kept` when something stays on this screen.
	// queueFronts reports every failure in its result, so a batch has no error path.
	function save(details = relationship, after?: () => void, kept?: () => void) {
		if (reviewed) {
			many.mutate(reviewed, {
				onSettled: () => many.reset(),
				onSuccess: (result) => {
					// A full queue refuses the rest. Stay, so the owner sees what was left out.
					const refused = result.excluded.length > reviewed.excluded.length;
					if (result.accepted.length || refused) kept?.();
					else after?.();
				},
			});
		} else if (files.front) {
			enqueue.mutate(prepareUpload({ ...files, front: files.front, relationship: details }), {
				onSuccess: () => after?.(),
				onError: () => kept?.(),
			});
		}
	}
	const count = reviewed?.accepted.length ?? 1;
	const billing =
		provider.data === null
			? ""
			: provider.data
				? t("cards.bill", { count, provider: provider.data })
				: t("capture.unknownProvider");
	return {
		shots,
		setShots,
		setShooting,
		setSaved,
		provider: provider.data,
		billing,
		index,
		setIndex,
		files,
		setFiles,
		relationship,
		setRelationship,
		introducer,
		setIntroducer,
		saving,
		receipt,
		step,
		save,
		restart,
		batch,
		setBatch,
		fallback,
		select,
		navigation,
		checking: review.isPending,
		abandon: () => review.variables?.controller.abort(),
		count,
		carried,
		setCarried,
		full: enqueue.error instanceof QueueFull ? enqueue.error.waiting : undefined,
		error: enqueue.error,
		retry: enqueue.isError ? () => enqueue.mutate(enqueue.variables) : undefined,
	};
}

type CaptureState = ReturnType<typeof useCapture>;

function CaptureResult({ receipt, restart }: Pick<CaptureState, "receipt" | "restart">) {
	const t = useT();
	const [, go] = useLocation();
	const online = useOnline();
	const { items } = useSyncExternalStore(uploads.subscribe, uploads.snapshot);
	const activeCapture = useContext(ActiveCapture);
	const clientKey = receipt?.clientKey;
	useLayoutEffect(() => {
		if (!activeCapture) return;
		activeCapture.current = clientKey;
		return () => {
			activeCapture.current = undefined;
		};
	}, [activeCapture, clientKey]);

	const id = receipt?.id;
	const waiting =
		clientKey && !id && items.some((row) => row.clientKey === clientKey && row.nextAt !== null);
	const message = id
		? t("capture.sent")
		: waiting
			? t(online ? "capture.waiting" : "capture.local")
			: "";
	return (
		<div className={receipt ? "grid gap-4 text-center py-4" : "sr-only"}>
			{id && <CheckCircle2 aria-hidden="true" size={44} className="mx-auto text-success-700" />}
			<div aria-live="polite" className="empty:sr-only">
				{message && (
					<h2 tabIndex={-1} className="text-xl font-semibold">
						{message}
					</h2>
				)}
			</div>
			{id && (
				<Button size="lg" onClick={() => go(`/cards/${id}`)}>
					{t("capture.view")}
				</Button>
			)}
			{receipt && (
				<Button size="lg" variant="secondary" onClick={restart}>
					{t("capture.continue")}
				</Button>
			)}
		</div>
	);
}

function CaptureProgress({
	index,
	step,
	receipt,
}: Pick<CaptureState, "index" | "step" | "receipt">) {
	const t = useT();
	const heading = useRef<HTMLHeadingElement>(null);
	useFocusOnChange(receipt ? null : step, () => heading.current);
	if (receipt) return null;
	return (
		<>
			<div className="flex gap-1.5">
				{steps.map((item, i) => (
					<div
						key={item}
						className={cx(
							"h-1 flex-1 rounded-full",
							i <= index ? "bg-brand-600" : "bg-hairline-strong",
						)}
					/>
				))}
			</div>
			<div aria-live="polite">
				<p className="text-sm text-brand-700">{t("capture.progress", { step: index + 1 })}</p>
				<h2 ref={heading} tabIndex={-1} className="text-xl font-semibold">
					{t(`capture.${step}`)}
					{index > 0 && (
						<span className="text-sm font-normal text-ink-secondary">{t("capture.optional")}</span>
					)}
				</h2>
			</div>
		</>
	);
}

function CaptureActions({ capture }: { capture: CaptureState }) {
	const t = useT();
	const { index, setIndex, files, setFiles, relationship, saving, step, save } = capture;
	return (
		<>
			<div className="flex flex-wrap items-center gap-2">
				{index > 0 && (
					<Button disabled={saving} variant="ghost" onClick={() => setIndex(index - 1)}>
						{t("capture.previous")}
					</Button>
				)}
				{step === "relationship" ? (
					<LimitButton
						loading={saving}
						disabled={!relationshipSchema.safeParse(relationship).success}
						className="flex-1"
						onClick={() => void save()}
					>
						{t("capture.save")}
					</LimitButton>
				) : (
					<>
						{index > 0 && (
							<Button
								className="flex-1"
								variant={files[step] ? "secondary" : "primary"}
								onClick={() => {
									const next = { ...files };
									delete next[step];
									setFiles(next);
									setIndex(index + 1);
								}}
							>
								{t("capture.skip")}
							</Button>
						)}
						{files[step] && (
							<Button className="flex-1" onClick={() => setIndex(index + 1)}>
								{t("capture.next")}
							</Button>
						)}
					</>
				)}
			</div>
			{step === "relationship" && (
				<Button
					variant="ghost"
					fullWidth
					disabled={saving}
					onClick={() => void save(emptyRelationship())}
				>
					{t("capture.skipRelationship")}
				</Button>
			)}
		</>
	);
}

function CarriedMeeting({ capture, onClear }: { capture: CaptureState; onClear: () => void }) {
	const t = useT();
	const { relationship } = capture;
	return (
		<div className="space-y-1 rounded-lg bg-surface-subtle p-3 text-sm wrap-anywhere">
			<p>
				{t("capture.carried", {
					details: [relationship.occasion, relationship.receivedDate].filter(Boolean).join(" · "),
				})}
			</p>
			<Button
				size="sm"
				variant="secondary"
				onClick={() => {
					capture.setRelationship({
						...relationship,
						occasion: "",
						receivedDate: null,
					});
					capture.setCarried(false);
					onClear();
				}}
			>
				{t("capture.clearDetails")}
			</Button>
		</div>
	);
}

function CaptureStep({ capture }: { capture: CaptureState }) {
	const t = useT();
	const picker = useRef<HTMLInputElement>(null);
	const { billing, files, setFiles, relationship, setRelationship, saving, step, retry } = capture;
	return (
		<>
			{step === "relationship" ? (
				<fieldset disabled={saving} className="min-w-0 space-y-3">
					<RelationshipFields
						introducer={capture.introducer}
						onPick={capture.setIntroducer}
						value={relationship}
						onChange={(value) => {
							setRelationship(value);
							if (
								value.occasion !== relationship.occasion ||
								value.receivedDate !== relationship.receivedDate
							)
								capture.setCarried(false);
						}}
					/>
					{billing && <p className="text-sm text-ink-secondary">{billing}</p>}
				</fieldset>
			) : (
				<Photo
					key={step}
					kind={step}
					file={files[step]}
					onPick={(file) => setFiles({ ...files, [step]: file })}
				/>
			)}
			{step === "front" && !files.front && (
				<>
					<input
						ref={picker}
						className="hidden"
						type="file"
						multiple
						accept="image/*"
						aria-label={t("capture.many")}
						onChange={(event) => {
							void capture.select(Array.from(event.target.files ?? []), true);
							event.target.value = "";
						}}
					/>
					<div className="space-y-2 border-t border-hairline pt-4">
						<Button variant="secondary" fullWidth onClick={() => picker.current?.click()}>
							{t("capture.many")}
						</Button>
						<p className="text-sm text-ink-secondary">{t("capture.manyHint")}</p>
						{typeof navigator.mediaDevices?.getUserMedia === "function" ? (
							<Button variant="secondary" fullWidth onClick={() => capture.setShots(0)}>
								{t("capture.burst")}
							</Button>
						) : (
							<p className="text-sm text-ink-secondary">{t("capture.noCameraAccess")}</p>
						)}
					</div>
				</>
			)}
			{capture.full !== undefined ? (
				<Alert as="p" actionError={capture.error} className="text-danger-700">
					{t("capture.full", { count: capture.full, limit: UPLOAD_LIMIT })}
				</Alert>
			) : (
				retry && (
					<ErrorState
						compact
						actionError={capture.error}
						title={t("capture.storage")}
						description={t("errors.storage")}
						onRetry={retry}
					/>
				)
			)}
		</>
	);
}

export default function Capture() {
	return (
		<TextLimitScope>
			<CaptureForm />
		</TextLimitScope>
	);
}

function CaptureForm() {
	const t = useT();
	const capture = useCapture();
	const { receipt, restart, relationship, batch, navigation, saving } = capture;
	const { leave, stay } = navigation;
	const panel = useRef<HTMLDivElement>(null);
	const burst = capture.shots !== undefined;
	useFocusOnChange(batch?.source ?? burst, () => panel.current?.querySelector("h2"));
	usePageHeader({ title: t("nav.capture"), back: "/cards" });
	return (
		<div className="mx-auto max-w-lg space-y-4">
			<UploadBridge />
			<UploadStatus
				receipt={() =>
					receipt || batch?.source.queued.length || burst
						? panel.current?.querySelector("h2")
						: null
				}
				onDiscard={(discarded) => {
					if (discarded === receipt?.clientKey) restart();
				}}
			/>
			<div ref={panel}>
				<Card className="space-y-5">
					{capture.shots !== undefined ? (
						<Burst
							count={capture.shots}
							setCount={capture.setShots}
							initial={relationship}
							provider={capture.provider}
							saving={saving}
							setSaving={capture.setShooting}
							setSaved={capture.setSaved}
							close={() => capture.setShots(undefined)}
							restart={restart}
						/>
					) : capture.checking ? (
						<output>{t("common.loading")}</output>
					) : batch ? (
						<BatchReview
							batch={batch.reviewed}
							editable={!!batch.source.accepted.length}
							fallback={capture.fallback}
							details={relationship}
							setDetails={capture.setRelationship}
							billing={capture.billing}
							saving={saving}
							save={() => capture.save()}
							restart={restart}
							remove={(position) =>
								capture.setBatch({
									...batch.source,
									accepted: batch.source.accepted.filter((row) => row.position !== position),
								})
							}
						/>
					) : (
						<>
							<CaptureResult receipt={receipt} restart={restart} />
							<CaptureProgress index={capture.index} step={capture.step} receipt={receipt} />
							{!receipt && (
								<>
									{capture.carried && (
										<CarriedMeeting
											capture={capture}
											onClear={() => panel.current?.querySelector("h2")?.focus()}
										/>
									)}
									<CaptureStep capture={capture} />
									<CaptureActions capture={capture} />
								</>
							)}
						</>
					)}
				</Card>
			</div>
			{leave && (
				<Dialog open title={t("capture.leave")} onClose={stay}>
					<div className="grid gap-2">
						<Button variant="secondary" onClick={stay}>
							{t("capture.stay")}
						</Button>
						{capture.checking ? (
							<output>{t("capture.checking")}</output>
						) : (
							capture.count > 0 && (
								<Button
									disabled={saving || !relationshipSchema.safeParse(relationship).success}
									onClick={() => capture.save(relationship, leave, stay)}
								>
									{t("capture.queueLeave")}
								</Button>
							)
						)}
						<Button
							variant="danger"
							disabled={saving}
							onClick={() => {
								capture.abandon();
								leave();
							}}
						>
							{t("capture.dropLeave")}
						</Button>
					</div>
				</Dialog>
			)}
		</div>
	);
}
