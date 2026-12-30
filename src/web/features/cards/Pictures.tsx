import { Crop, ImagePlus, RotateCcw, RotateCw, ZoomIn } from "lucide-react";
import { useEffect, useRef, useState } from "react";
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

function Outline({
	image,
	onSave,
	onClose,
	busy,
	disabled,
	warning,
}: {
	image: CardImage;
	onSave: (input: CardImageAdjust) => void;
	onClose: () => void;
	busy: boolean;
	disabled: boolean;
	warning: string;
}) {
	const t = useT();
	const corners = useCornerPlacement(image, busy);
	const { quad, selected } = corners;
	const [rotation, setRotation] = useState(image.rotation);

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
			onClose={onClose}
		>
			<CornerFrame corners={corners} />
			<RotationControls rotation={rotation} setRotation={setRotation} busy={busy} />
			<p className="text-sm text-ink-secondary mb-3">{warning}</p>
			<Button
				fullWidth
				loading={busy}
				disabled={disabled}
				onClick={() => onSave(cardImageAdjustSchema.parse({ quad, rotation }))}
			>
				{t("cards.apply")}
			</Button>
		</Dialog>
	);
}

type PicturesProps = {
	card: CardDetail;
	run: (action: () => Promise<CardDetail>) => Promise<boolean>;
	busy: boolean;
	disabled: boolean;
	warning: string;
};

function usePictures({ card, run, busy, disabled, warning }: PicturesProps) {
	const t = useT();
	const confirm = useConfirm();
	const [side, setSide] = useState<CardSide>("front");
	const [original, setOriginal] = useState(false);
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
	const {
		current,
		sha,
		side,
		original,
		setOriginal,
		dialog,
		setDialog,
		warning,
		disabled,
		adjust,
	} = pictures;
	if (!current || !sha) return null;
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
					src={blobUrl(sha)}
					alt={t(`capture.${side}`)}
				/>
				<ZoomIn className="absolute bottom-1 right-1 rounded-lg bg-surface/90 p-1 size-8" />
			</button>
			<SegmentedControl
				fullWidth
				className="[&>label]:min-h-11"
				ariaLabel={t("cards.display")}
				value={original ? "original" : "cropped"}
				onChange={(value) => setOriginal(value === "original")}
				options={["cropped", "original"].map((value) => ({
					value,
					label: value === "original" ? t("cards.original") : t("cards.cropped"),
				}))}
			/>
			<Dialog
				open={dialog === "view"}
				size="lg"
				title={t(`capture.${side}`)}
				onClose={() => setDialog(null)}
			>
				<img className="w-full object-contain" src={blobUrl(sha)} alt={t(`capture.${side}`)} />
			</Dialog>
			{dialog === "edit" && (
				<Outline
					key={current.originalSha}
					image={current}
					warning={warning}
					busy={pictures.busy}
					disabled={disabled}
					onClose={() => setDialog(null)}
					onSave={adjust}
				/>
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
			{card.codes.map((code) => (
				<div key={code.id} className="text-sm border-t border-hairline pt-2">
					<strong>
						{t(`capture.${code.side}`)} · {code.format}
					</strong>
					<p className="whitespace-pre-wrap wrap-anywhere">{code.text}</p>
				</div>
			))}
		</Card>
	);
}
