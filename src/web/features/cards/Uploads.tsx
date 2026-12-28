import { CloudUpload } from "lucide-react";
import { useRef, useState, useSyncExternalStore } from "react";
import { errorText } from "../../data/errors.ts";
import { inCaptureOrder, type Replacement, type Upload, uploads } from "../../data/uploads.ts";
import { useT } from "../../i18n/index.tsx";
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
			<span className="block">
				{item.front.name} · {t(status)}
			</span>{" "}
			{!quota && (
				<span className="block text-danger-700">
					{item.failure === "oversize"
						? t("capture.oversize")
						: typeof item.lastError === "string"
							? t("errors.uploadFailed")
							: errorText(t, item.lastError)}
				</span>
			)}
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
	// Announce each problem independently so a refusal never repeats the count or earlier errors.
	const ready = useLiveRegionReady();
	const quota = item.failure === "quota";
	const paused = item.nextAt === null;
	return (
		<div className="border-t border-brand-200 pt-2">
			<output className="block">{ready && <UploadMessage item={item} />}</output>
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

export function UploadStatus({ onDiscard }: { onDiscard?: (key: string) => void }) {
	const { items } = useSyncExternalStore(uploads.subscribe, uploads.snapshot);
	const showQueue = useLiveRegionReady() && items.length > 0;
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
				{showQueue &&
					inCaptureOrder(items).map(
						(item) =>
							(item.lastError || item.nextAt === null) && (
								<UploadProblem key={item.clientKey} item={item} resolve={resolve} />
							),
					)}
			</Card>
		</>
	);
}
