import { CloudUpload } from "lucide-react";
import {
	useEffect,
	useEffectEvent,
	useLayoutEffect,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import { errorText } from "../../data/errors.ts";
import { inCaptureOrder, type Replacement, type Upload, uploads } from "../../data/uploads.ts";
import { type TranslateFn, useT } from "../../i18n/index.tsx";
import { pageHeading } from "../../ui/focus.ts";
import { Button, Card, ErrorState, useConfirm, useLiveRegionReady } from "../../ui/index.ts";
import { useOnline } from "./shared.tsx";

/** Surface storage failures on card screens even when the queue could not be read. */
export function UploadBridge() {
	const { error } = useSyncExternalStore(uploads.subscribe, uploads.snapshot);
	const t = useT();
	return error ? (
		<ErrorState
			compact
			title={t("capture.storage")}
			description={t("errors.storage")}
			onRetry={uploads.resume}
		/>
	) : null;
}

const replaceLabels = {
	front: "capture.replaceFront",
	back: "capture.replaceBack",
	portrait: "capture.replacePortrait",
} as const;

function ReplacePhoto({
	side,
	replace,
}: {
	side: Replacement["side"];
	replace: (replacement: Replacement) => void;
}) {
	const t = useT();
	const input = useRef<HTMLInputElement>(null);
	const label = t(replaceLabels[side]);
	return (
		<>
			<input
				ref={input}
				type="file"
				accept="image/*"
				aria-label={label}
				className="hidden"
				onChange={(event) => {
					const file = event.target.files?.[0];
					if (file) replace({ side, file });
					event.target.value = "";
				}}
			/>
			<Button size="sm" variant="secondary" onClick={() => input.current?.click()}>
				{label}
			</Button>
		</>
	);
}

export function Thumbnail({ file }: { file: File }) {
	const [src, setSrc] = useState<string>();
	useEffect(() => {
		const url = URL.createObjectURL(file);
		setSrc(url);
		return () => URL.revokeObjectURL(url);
	}, [file]);
	return (
		<img
			className="h-12 w-16 shrink-0 rounded object-contain bg-surface-subtle"
			alt=""
			src={src}
			loading="lazy"
		/>
	);
}

function refusal(t: TranslateFn, item: Upload) {
	return item.failure === "oversize"
		? t("capture.oversize")
		: typeof item.lastError === "string"
			? t("errors.uploadFailed")
			: errorText(t, item.lastError);
}

function hasProblem(item: Upload) {
	return item.lastError || item.nextAt === null;
}

function UploadMessage({ item }: { item: Upload }) {
	const t = useT();
	const quota = item.failure === "quota";
	const status = quota
		? "capture.quota"
		: item.nextAt === null
			? "capture.failed"
			: "capture.retrying";
	return (
		<span>
			<span className="block font-medium">
				{t(item.nextAt === null ? "capture.paused" : "capture.sendFailed")}
			</span>
			<span className="block">
				{item.front.name} · {t(status)}
			</span>{" "}
			{!quota && <span className="block text-danger-700">{refusal(t, item)}</span>}
		</span>
	);
}

function UploadProblem({
	item,
	resolve,
}: {
	item: Upload;
	resolve: (key: string, discard: boolean, replacement?: Replacement) => Promise<void>;
}) {
	const t = useT();
	const online = useOnline();
	const quota = item.failure === "quota";
	const paused = item.nextAt === null;
	return (
		<div className="min-w-0">
			<UploadMessage item={item} />
			{paused && (
				<div className="mt-2 flex flex-wrap gap-2">
					{!quota &&
						(["front", "back", "portrait"] as const).map(
							(side) =>
								item[side] && (
									<ReplacePhoto
										key={side}
										side={side}
										replace={(photo) => void resolve(item.clientKey, false, photo)}
									/>
								),
						)}
					<Button size="sm" disabled={!online} onClick={() => void resolve(item.clientKey, false)}>
						{t("common.retry")}
					</Button>
					<Button size="sm" variant="secondary" onClick={() => void resolve(item.clientKey, true)}>
						{t("capture.discard")}
					</Button>
				</div>
			)}
		</div>
	);
}

const PAGE_SIZE = 50;

function UploadList({
	receipt,
	items,
	sending,
	resolve,
}: {
	receipt: ReceiptHeading | undefined;
	items: Upload[];
	sending: string | undefined;
	resolve: (key: string, discard: boolean, replacement?: Replacement) => Promise<void>;
}) {
	const t = useT();
	const [page, setPage] = useState(0);
	const last = Math.ceil(items.length / PAGE_SIZE) - 1;
	const current = Math.min(last, page);
	const start = current * PAGE_SIZE;
	const list = useRef<HTMLOListElement>(null);
	const region = useRef<HTMLDivElement>(null);
	const restoreFocus = useEffectEvent(() => (receipt?.() ?? pageHeading())?.focus());
	useLayoutEffect(() => {
		const root = region.current;
		return () => {
			if (root?.contains(document.activeElement)) restoreFocus();
		};
	}, []);
	function move(next: number) {
		setPage(next);
		list.current?.scrollTo(0, 0);
		list.current?.focus();
	}
	return (
		<div ref={region}>
			{last > 0 && (
				<div className="flex flex-wrap gap-2 items-center">
					<Button
						size="sm"
						variant="secondary"
						disabled={!current}
						onClick={() => move(current - 1)}
					>
						{t("capture.older")}
					</Button>
					<output>
						{t("capture.range", {
							start: start + 1,
							end: Math.min(start + PAGE_SIZE, items.length),
							count: items.length,
						})}
					</output>
					<Button
						size="sm"
						variant="secondary"
						disabled={current === last}
						onClick={() => move(current + 1)}
					>
						{t("capture.newer")}
					</Button>
				</div>
			)}
			<ol
				ref={list}
				// biome-ignore lint/a11y/noNoninteractiveTabindex: The scrollable queue needs keyboard access even when no row has actions.
				tabIndex={0}
				aria-label={t("capture.queue")}
				className="max-h-64 space-y-2 overflow-y-auto p-1"
			>
				{items.slice(start, start + PAGE_SIZE).map((item) => (
					<li
						key={item.clientKey}
						className="flex gap-3 items-start border-t border-brand-200 pt-2"
					>
						<Thumbnail file={item.front} />
						{sending === item.clientKey ? (
							<span>
								{item.front.name} · {t("capture.sending")}
							</span>
						) : hasProblem(item) ? (
							<UploadProblem item={item} resolve={resolve} />
						) : (
							<span>
								{item.front.name} · {t("capture.pending")}
							</span>
						)}
					</li>
				))}
			</ol>
		</div>
	);
}

type ReceiptHeading = () => HTMLHeadingElement | null | undefined;

export function UploadStatus({
	onDiscard,
	receipt,
}: {
	onDiscard?: (key: string) => void;
	receipt?: ReceiptHeading;
}) {
	const { items, sending } = useSyncExternalStore(uploads.subscribe, uploads.snapshot);
	const showQueue = useLiveRegionReady() && items.length > 0;
	const problems = Array.from(items).filter(hasProblem);
	const newest = problems.sort((a, b) => (b.failedAt ?? 0) - (a.failedAt ?? 0))[0];
	const t = useT();
	const confirm = useConfirm();
	const [problem, setProblem] = useState(false);
	async function resolve(key: string, discard: boolean, replacement?: Replacement) {
		if (
			discard &&
			!(await confirm({
				title: t("capture.discard"),
				description: t("capture.discardHint"),
				tone: "danger",
			}))
		)
			return;
		try {
			await uploads.resolve(key, discard, replacement);
			if (discard) onDiscard?.(key);
			setProblem(false);
		} catch {
			setProblem(true);
		}
	}
	return (
		<>
			{problem && (
				<ErrorState
					compact
					title={t("capture.storage")}
					description={t("errors.storage")}
					onRetry={() => {
						setProblem(false);
						uploads.resume();
					}}
				/>
			)}
			<Card
				tinted
				padding={showQueue ? "sm" : "none"}
				className={showQueue ? "space-y-2 text-sm wrap-anywhere" : "sr-only"}
			>
				<output className="block font-semibold text-brand-700">
					{showQueue && (
						<span className="flex items-center gap-2">
							<CloudUpload size={20} aria-hidden="true" />
							{t(items.some((item) => item.nextAt === null) ? "capture.unsent" : "capture.queued", {
								count: items.length,
							})}
						</span>
					)}
				</output>
				<output className="block empty:sr-only" aria-atomic="true">
					{showQueue &&
						newest &&
						t(problems.length === 1 ? "capture.attentionOne" : "capture.attention", {
							count: problems.length,
							name: newest.front.name,
						}) +
							" " +
							(newest.failure === "quota" ? t("capture.quota") : refusal(t, newest))}
				</output>
				{showQueue && (
					<UploadList
						receipt={receipt}
						items={inCaptureOrder(items)}
						sending={sending}
						resolve={resolve}
					/>
				)}
			</Card>
		</>
	);
}
