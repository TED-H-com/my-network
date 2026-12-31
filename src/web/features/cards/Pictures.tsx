import { Crop, ImagePlus, RotateCcw, RotateCw, ZoomIn } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
	blobUrl,
	type CardDetail,
	type CardImage,
	type CardImageAdjust,
	cardImageAdjustSchema,
} from "../../../shared/api.ts";
import { fullFrameQuad, type Point } from "../../../shared/geometry.ts";
import { CARD_SIDES, type CardSide } from "../../../shared/vocab.ts";
import { cardsApi } from "../../data/cards.ts";
import { qrOmissionText } from "../../data/errors.ts";
import { joinSentences, useT } from "../../i18n/index.tsx";
import { topDialog } from "../../ui/focus.ts";
import {
	Button,
	Card,
	Dialog,
	IconButton,
	SegmentedControl,
	Tabs,
	useConfirm,
	useToast,
} from "../../ui/index.ts";
import { moveCorner } from "./model.ts";

function useCornerPlacement(image: CardImage, busy: boolean) {
	const [quad, setQuad] = useState(image.quad ?? fullFrameQuad(image.width, image.height));
	const [selected, setSelected] = useState<number | null>(null);
	const frame = useRef<HTMLDivElement>(null);
	const press = useRef<{ x: number; y: number } | null>(null);

	useEffect(() => {
		if (selected === null) return;
		// Cancel placement before the dialog handles Escape, even after focus moves.
		const cancel = (event: KeyboardEvent) => {
			if (event.key !== "Escape" || !topDialog()?.panel.contains(frame.current)) return;
			event.preventDefault();
			event.stopPropagation();
			setSelected(null);
		};
		document.addEventListener("keydown", cancel, true);
		return () => document.removeEventListener("keydown", cancel, true);
	}, [selected]);

	function placeCorner(index: number, clientX: number, clientY: number) {
		const rect = frame.current?.getBoundingClientRect();
		if (!rect || busy) return;
		const x = ((clientX - rect.left) * image.width) / rect.width;
		const y = ((clientY - rect.top) * image.height) / rect.height;
		setQuad((current) => moveCorner(current, index, { x, y }, image));
		setSelected(null);
	}

	return { image, busy, quad, setQuad, selected, setSelected, frame, press, placeCorner };
}

type CornerPlacement = ReturnType<typeof useCornerPlacement>;

function CornerHandle({
	corners,
	point,
	index,
}: {
	corners: CornerPlacement;
	point: Point;
	index: number;
}) {
	const t = useT();
	const { image, busy, quad, setQuad, selected, setSelected, press, placeCorner } = corners;
	return (
		<button
			type="button"
			disabled={busy}
			aria-label={t("cards.corner", { n: index + 1 })}
			aria-pressed={selected === index}
			className="absolute size-11 grid place-items-center -translate-1/2 touch-none cursor-move rounded-full"
			style={{
				left: `${(point.x * 100) / image.width}%`,
				top: `${(point.y * 100) / image.height}%`,
			}}
			onPointerDown={(e) => {
				if (e.button !== 0) return;
				press.current = { x: e.clientX, y: e.clientY };
				e.currentTarget.setPointerCapture(e.pointerId);
			}}
			onPointerMove={(e) => {
				if (busy || !e.currentTarget.hasPointerCapture(e.pointerId)) return;
				const start = press.current;
				if (start && Math.hypot(e.clientX - start.x, e.clientY - start.y) < 3) return;
				press.current = null;
				placeCorner(index, e.clientX, e.clientY);
			}}
			onClick={(e) => {
				// A drag can end in a click. Keyboard activation has no pointer press.
				if (e.detail === 0 || press.current) {
					setSelected(selected === index ? null : index);
				}
			}}
			onKeyDown={(e) => {
				const dx = Number(e.key === "ArrowRight") - Number(e.key === "ArrowLeft");
				const dy = Number(e.key === "ArrowDown") - Number(e.key === "ArrowUp");
				if (dx || dy) {
					e.preventDefault();
					const step = e.shiftKey ? 10 : 1;
					setQuad(
						moveCorner(quad, index, { x: point.x + dx * step, y: point.y + dy * step }, image),
					);
				}
			}}
		>
			<span className="size-6 bg-brand-700 border-2 border-on-accent shadow rounded-full" />
		</button>
	);
}

function CornerFrame({ corners }: { corners: CornerPlacement }) {
	const t = useT();
	const { image, frame, selected, placeCorner, quad } = corners;
	return (
		<div className="p-6">
			<div
				ref={frame}
				className="relative"
				style={{ aspectRatio: `${image.width}/${image.height}` }}
			>
				<img
					src={blobUrl(image.originalSha)}
					alt={t(`capture.${image.side}`)}
					draggable={false}
					className="w-full h-full select-none"
				/>
				<svg
					aria-hidden="true"
					onClick={(e) => {
						if (selected !== null) placeCorner(selected, e.clientX, e.clientY);
					}}
					className="absolute inset-0 size-full"
					viewBox={`0 0 ${image.width} ${image.height}`}
				>
					<polygon
						points={quad.map((p) => `${p.x},${p.y}`).join(" ")}
						className="fill-brand-500/15 stroke-brand-500"
						strokeWidth={3}
						vectorEffect="non-scaling-stroke"
					/>
				</svg>
				{quad.map((point, i) => (
					<CornerHandle
						key={["tl", "tr", "br", "bl"][i]}
						corners={corners}
						point={point}
						index={i}
					/>
				))}
			</div>
		</div>
	);
}

function RotationControls({
	rotation,
	setRotation,
	busy,
}: {
	rotation: number;
	setRotation: (rotation: number) => void;
	busy: boolean;
}) {
	const t = useT();
	return (
		<div className="flex gap-3 items-center justify-center my-3">
			<IconButton
				variant="secondary"
				disabled={busy}
				icon={RotateCcw}
				label={t("cards.left")}
				onClick={() => setRotation((rotation + 270) % 360)}
			/>
			<span>{t("cards.rotation", { rotation })}</span>
			<IconButton
				variant="secondary"
				disabled={busy}
				icon={RotateCw}
				label={t("cards.right")}
				onClick={() => setRotation((rotation + 90) % 360)}
			/>
		</div>
	);
}

function Outline({ image, pictures }: { image: CardImage; pictures: PictureState }) {
	const t = useT();
	const confirm = useConfirm();
	const { busy, disabled, warning, adjust, setDialog, run, id } = pictures;
	const corners = useCornerPlacement(image, busy);
	const { quad, selected, setQuad, setSelected } = corners;
	const [rotation, setRotation] = useState(image.rotation);
	const reset = useRef<HTMLButtonElement>(null);
	const undo = useRef<HTMLButtonElement>(null);
	const [focus, setFocus] = useState<"reset" | "undo" | "heading" | null>(null);
	useLayoutEffect(() => {
		if (!focus || busy) return;
		const control = focus === "reset" ? reset.current : focus === "undo" ? undo.current : null;
		const heading = reset.current?.closest("dialog")?.querySelector("h2");
		if (heading) heading.tabIndex = -1;
		(control ?? heading)?.focus();
		setFocus(null);
	}, [focus, busy]);

	async function restore(change?: string) {
		const whole = fullFrameQuad(image.width, image.height);
		if (
			!change &&
			!(await confirm({
				title: t("cards.resetOutline"),
				description: joinSentences(t("cards.resetOutlineHint"), warning),
			}))
		)
			return;
		const success = await run(async () => {
			const saved = change
				? await cardsApi.undoAdjust(id, image.side, change)
				: await cardsApi.adjust(id, image.side, { quad: whole, rotation: 0 });
			const side = saved.images.find((item) => item.side === image.side);
			setQuad(side?.quad ?? whole);
			setRotation(side?.rotation ?? 0);
			setSelected(null);
			return saved;
		});
		setFocus(change ? (success ? "heading" : "undo") : "reset");
	}

	return (
		<Dialog
			open
			size="lg"
			title={t("cards.adjust")}
			description={
				<span aria-live="polite">
					{selected === null ? t("cards.drag") : t("cards.placeCorner", { n: selected + 1 })}
				</span>
			}
			dismissible={!busy}
			onClose={() => setDialog(null)}
		>
			<CornerFrame corners={corners} />
			<RotationControls rotation={rotation} setRotation={setRotation} busy={busy} />
			<p className="text-sm text-ink-secondary mb-3">{warning}</p>
			{pictures.outlineError && (
				<p role="alert" className="mb-2 text-danger-700">
					{pictures.outlineError}
				</p>
			)}
			<div className="mb-2 flex flex-wrap justify-center gap-2">
				<Button ref={reset} variant="secondary" disabled={disabled} onClick={() => restore()}>
					{t("cards.resetOutline")}
				</Button>
				{image.undoAdjustmentId && (
					<Button
						ref={undo}
						variant="secondary"
						disabled={disabled}
						onClick={() => restore(image.undoAdjustmentId)}
					>
						{t("cards.undoOutline")}
					</Button>
				)}
			</div>
			<Button
				fullWidth
				loading={busy}
				disabled={disabled}
				onClick={() => adjust(cardImageAdjustSchema.parse({ quad, rotation }))}
			>
				{t("cards.apply")}
			</Button>
		</Dialog>
	);
}

type PicturesProps = {
	outlineError: string | null;
	card: CardDetail;
	run: (action: () => Promise<CardDetail>) => Promise<boolean>;
	busy: boolean;
	disabled: boolean;
	warning: string;
};

function usePictures({ card, run, busy, disabled, warning, outlineError }: PicturesProps) {
	const t = useT();
	const confirm = useConfirm();
	const [side, setSide] = useState<CardSide>("front");
	const [original, setOriginal] = useState(false);
	const [enhanced, setEnhanced] = useState(false);
	const [dialog, setDialog] = useState<"view" | "edit" | null>(null);
	const file = useRef<HTMLInputElement>(null);
	const current = card.images.find((item) => item.side === side);
	const sha =
		current && (original ? current.originalSha : (current.croppedSha ?? current.originalSha));
	const replace = current ? t("cards.replace") : t("cards.addBack");
	async function upload(image: File) {
		if (
			await confirm({
				title: replace,
				description: current ? joinSentences(t("cards.replaceHint"), warning) : warning,
				tone: current ? "danger" : "primary",
			})
		)
			await run(() => cardsApi.replace(card.id, side, image));
	}

	async function adjust(input: CardImageAdjust) {
		if (await run(() => cardsApi.adjust(card.id, side, input))) setDialog(null);
	}

	async function removeBack() {
		if (
			await confirm({
				title: t("cards.removeBack"),
				description: joinSentences(t("cards.backHint"), warning),
				tone: "danger",
			})
		) {
			if (await run(() => cardsApi.removeBack(card.id))) setSide("front");
		}
	}

	return {
		id: card.id,
		outlineError,
		run,
		enhanced,
		setEnhanced,
		side,
		setSide,
		original,
		setOriginal,
		dialog,
		setDialog,
		file,
		current,
		sha,
		replace,
		upload,
		adjust,
		removeBack,
		busy,
		disabled,
		warning,
	};
}

type PictureState = ReturnType<typeof usePictures>;

function PicturePreview({ pictures }: { pictures: PictureState }) {
	const t = useT();
	const toast = useToast();
	const { current, sha, side, original, setOriginal, dialog, setDialog, enhanced, setEnhanced } =
		pictures;
	if (!current || !sha) return null;
	const showEnhanced = enhanced && !original && !!current.croppedSha;
	const src = showEnhanced ? cardsApi.enhancedUrl(pictures.id, side, sha) : blobUrl(sha);
	function onError() {
		if (!showEnhanced) return;
		setEnhanced(false);
		toast.error(t("cards.enhanceError"));
	}
	const toggle = (
		<Button
			fullWidth
			variant={showEnhanced ? "primary" : "secondary"}
			aria-pressed={showEnhanced}
			disabled={!current.croppedSha}
			onClick={() => {
				setOriginal(false);
				setEnhanced(!showEnhanced);
			}}
		>
			{t("cards.enhanced")}
		</Button>
	);
	return (
		<>
			<button
				type="button"
				aria-label={t("cards.enlarge")}
				className="relative block w-full rounded-xl bg-surface-subtle cursor-zoom-in"
				onClick={() => setDialog("view")}
			>
				<img
					loading="lazy"
					className="w-full aspect-[5/3] object-contain"
					src={src}
					onError={onError}
					alt={t(`capture.${side}`)}
				/>
				<ZoomIn className="absolute bottom-1 right-1 rounded-lg bg-surface/90 p-1 size-8" />
			</button>
			<SegmentedControl
				fullWidth
				className="[&>label]:min-h-11"
				ariaLabel={t("cards.display")}
				value={original ? "original" : "cropped"}
				onChange={(value) => {
					setOriginal(value === "original");
					setEnhanced(false);
				}}
				options={["cropped", "original"].map((value) => ({
					value,
					label: value === "original" ? t("cards.original") : t("cards.cropped"),
				}))}
			/>
			{toggle}
			<Dialog
				footer={toggle}
				open={dialog === "view"}
				size="lg"
				title={t(`capture.${side}`)}
				onClose={() => setDialog(null)}
			>
				<img
					className="w-full object-contain"
					src={src}
					onError={onError}
					alt={t(`capture.${side}`)}
				/>
			</Dialog>
			{dialog === "edit" && (
				<Outline key={current.originalSha} image={current} pictures={pictures} />
			)}
		</>
	);
}

function PictureActions({ pictures }: { pictures: PictureState }) {
	const t = useT();
	const { current, disabled, setDialog, file, replace, upload, side, removeBack } = pictures;
	return (
		<div className="flex flex-wrap gap-1">
			{current && (
				<Button
					variant="ghost"
					size="sm"
					leadingIcon={Crop}
					disabled={disabled}
					onClick={() => setDialog("edit")}
				>
					{t("cards.adjust")}
				</Button>
			)}
			<input
				type="file"
				className="hidden"
				ref={file}
				aria-label={replace}
				accept="image/*"
				onChange={(event) => {
					const selected = event.target.files?.[0];
					event.target.value = "";
					if (selected) void upload(selected);
				}}
			/>
			<Button
				variant="ghost"
				size="sm"
				disabled={disabled}
				leadingIcon={ImagePlus}
				onClick={() => file.current?.click()}
			>
				{replace}
			</Button>
			{side === "back" && current && (
				<Button
					variant="ghost"
					size="sm"
					className="text-danger-700"
					disabled={disabled}
					onClick={removeBack}
				>
					{t("cards.removeBack")}
				</Button>
			)}
		</div>
	);
}

export function Pictures(props: PicturesProps) {
	const t = useT();
	const { card } = props;
	const pictures = usePictures(props);
	return (
		<Card padding="sm" className="space-y-3">
			<Tabs
				ariaLabel={t("cards.side")}
				tabs={CARD_SIDES.map((value) => ({ value, label: t(`capture.${value}`) }))}
				value={pictures.side}
				onChange={pictures.setSide}
			/>
			<PicturePreview pictures={pictures} />
			{card.status !== "archived" && <PictureActions pictures={pictures} />}
			{card.codes.map((code) => {
				const omission =
					card.extraction?.omittedQrCodes?.find((item) => item.codeId === code.id) ??
					card.omittedQrCodes?.find((item) => item.codeId === code.id);
				return (
					<div key={code.id} className="text-sm border-t border-hairline pt-2">
						<strong>
							{t(`capture.${code.side}`)} · {code.format}
						</strong>
						{omission && <p className="my-1 font-medium">{qrOmissionText(t, omission)}</p>}
						<p className="whitespace-pre-wrap wrap-anywhere">{code.text}</p>
					</div>
				);
			})}
		</Card>
	);
}
