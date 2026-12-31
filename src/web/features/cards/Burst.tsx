import { Camera } from "lucide-react";
import { useRef, useState } from "react";
import { type Relationship, relationshipSchema } from "../../../shared/confirm.ts";
import { prepareUpload, QueueFull, UPLOAD_LIMIT, uploads } from "../../data/uploads.ts";
import { useT } from "../../i18n/index.tsx";
import { useFocusOnChange } from "../../ui/focus.ts";
import { Button } from "../../ui/index.ts";
import { LimitButton } from "../../ui/textLimits.tsx";
import { carriedDetails } from "./batch.ts";
import { RelationshipFields } from "./shared.tsx";
import { Thumbnail } from "./Uploads.tsx";
import { useCamera } from "./useCamera.ts";

async function frame(video: HTMLVideoElement, number: number) {
	const canvas = document.createElement("canvas");
	canvas.width = video.videoWidth;
	canvas.height = video.videoHeight;
	const context = canvas.getContext("2d");
	if (!context) return null;
	context.drawImage(video, 0, 0);
	const blob = await new Promise<Blob | null>((resolve) =>
		canvas.toBlob(resolve, "image/jpeg", 0.9),
	);
	return blob && new File([blob], `shot-${number}.jpg`, { type: "image/jpeg" });
}

export function Burst({
	count,
	setCount,
	initial,
	provider,
	saving,
	setSaving,
	setSaved,
	close,
	restart,
}: {
	count: number;
	setCount: (value: number) => void;
	initial: Relationship;
	provider: string | null | undefined;
	saving: boolean;
	setSaving: (value: boolean) => void;
	setSaved: (value: Relationship) => void;
	close: () => void;
	restart: () => void;
}) {
	const t = useT();
	const camera = useCamera();
	const [details, setDetails] = useState(() => carriedDetails(initial));
	const [last, setLast] = useState<File>();
	const [failure, setFailure] = useState<number | "storage">();
	const [done, setDone] = useState(false);
	const heading = useRef<HTMLHeadingElement>(null);
	const shutter = useRef<HTMLButtonElement>(null);
	const setup = camera.phase === "setup";
	const playing = camera.phase === "playing";
	useFocusOnChange(done ? "done" : camera.phase, () =>
		playing ? shutter.current : heading.current,
	);
	// Button disables the native control while loading. Restore its focus
	// after a write unless the owner has moved to another control. Focusing
	// also brings the shutter back into view when the queue above has grown.
	useFocusOnChange(saving, () =>
		saving || document.activeElement !== document.body ? null : shutter.current,
	);

	async function shoot() {
		if (!camera.video.current) return;
		setSaving(true);
		setFailure(undefined);
		try {
			const front = await frame(camera.video.current, count + 1);
			if (!front) {
				setFailure("storage");
				return;
			}
			const relationship = carriedDetails(details);
			await uploads.add(prepareUpload({ front, relationship }));
			setCount(count + 1);
			setLast(front);
			setSaved(relationship);
		} catch (error) {
			setFailure(error instanceof QueueFull ? error.waiting : "storage");
		} finally {
			setSaving(false);
		}
	}

	function finish() {
		camera.stop();
		if (!count) close();
		else setDone(true);
	}

	const meeting = [details.occasion, details.receivedDate].filter(Boolean).join(" · ");
	return (
		<div className="space-y-3 wrap-anywhere">
			<h2 ref={heading} tabIndex={-1} className="text-xl font-semibold" aria-live="polite">
				{done
					? t("capture.burstDone", { count })
					: t(setup || playing ? "capture.burst" : "capture.cameraOff")}
			</h2>
			<video
				ref={camera.video}
				autoPlay
				playsInline
				muted
				aria-label={t("capture.preview")}
				className={
					playing ? "w-full max-h-[36dvh] rounded-xl bg-surface-subtle object-contain" : "hidden"
				}
			/>
			{done ? (
				<Button size="lg" fullWidth onClick={restart}>
					{t("capture.continue")}
				</Button>
			) : (
				<>
					{setup ? (
						<>
							<p>{t("capture.burstHint")}</p>
							<fieldset disabled={camera.starting} className="min-w-0 space-y-3">
								<p>{t("capture.burstShared")}</p>
								<RelationshipFields sharedOnly value={details} onChange={setDetails} />
							</fieldset>
							{provider !== null && (
								<p className="text-sm text-ink-secondary">
									{provider ? t("capture.burstBill", { provider }) : t("capture.unknownProvider")}
								</p>
							)}
						</>
					) : (
						<div className="flex min-h-12 items-center gap-3">
							{last && <Thumbnail file={last} />}
							<div className="min-w-0">
								<p aria-live="polite" className="font-semibold">
									{t("capture.added", { count })}
								</p>
								<p className="truncate text-sm text-ink-secondary" title={meeting}>
									{meeting}
								</p>
							</div>
						</div>
					)}
					{camera.error && (
						<p role="alert" className="text-danger-700">
							{t(`capture.${camera.error}`)}
						</p>
					)}
					{failure !== undefined && (
						<p role="alert" className="text-danger-700">
							{failure === "storage"
								? t("capture.storage")
								: t("capture.full", { count: failure, limit: UPLOAD_LIMIT })}
							<span className="block">{t("capture.notAdded")}</span>
						</p>
					)}
					<div className="flex flex-wrap gap-2">
						{playing ? (
							<Button
								ref={shutter}
								size="lg"
								// Stay clear of the phone navigation when focus scrolls to it.
								className="flex-1 scroll-mb-28"
								leadingIcon={Camera}
								loading={saving}
								onClick={shoot}
							>
								{t("capture.shutter")}
							</Button>
						) : (
							<LimitButton
								className="flex-1"
								loading={camera.starting}
								disabled={!relationshipSchema.safeParse(details).success}
								onClick={camera.start}
							>
								{t(setup ? "capture.startCamera" : "capture.restartCamera")}
							</LimitButton>
						)}
						<Button variant="ghost" disabled={saving} onClick={finish}>
							{t(setup ? "capture.returnFront" : "capture.finish")}
						</Button>
					</div>
				</>
			)}
		</div>
	);
}
