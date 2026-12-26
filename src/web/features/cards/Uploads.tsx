import { CloudUpload } from "lucide-react";
import { useEffect, useState, useSyncExternalStore } from "react";
import { cardsApi } from "../../data/cards.ts";
import { IndexedUploads, UploadQueue } from "../../data/uploads.ts";
import { useT } from "../../i18n/index.tsx";
import { Button, Card, ErrorState, useConfirm, useToast } from "../../ui/index.ts";
import { useInvalidate, useOnline } from "./shared.tsx";

export const uploads = new UploadQueue(new IndexedUploads(), cardsApi.upload);

export function UploadBridge() {
	const t = useT();
	const toast = useToast();
	const invalidate = useInvalidate();
	useEffect(
		() =>
			uploads.onSuccess(() => {
				invalidate();
				toast.success(t("capture.uploaded"));
			}),
		[invalidate, t, toast],
	);
	useEffect(() => uploads.start(), []);
	return null;
}

export function UploadStatus({ onDiscard }: { onDiscard?: (key: string) => void }) {
	const { items, error } = useSyncExternalStore(uploads.subscribe, uploads.snapshot);
	const t = useT();
	const confirm = useConfirm();
	const online = useOnline();
	const [problem, setProblem] = useState("");
	async function resolve(key: string, discard: boolean) {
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
			await uploads.resolve(key, discard);
			if (discard) onDiscard?.(key);
			setProblem("");
		} catch (e) {
			setProblem(String(e));
		}
	}
	return (
		<>
			{(error || problem) && (
				<ErrorState
					compact
					title={t("capture.storage")}
					description={error || problem}
					onRetry={() => {
						setProblem("");
						uploads.resume();
					}}
				/>
			)}
			{items.length > 0 && (
				<Card tinted padding="sm" className="space-y-2 text-sm wrap-anywhere">
					<output className="flex items-center gap-2 font-semibold text-brand-700">
						<CloudUpload size={20} />
						{t("capture.queued", { count: items.length })}
					</output>
					{items.map(
						(item) =>
							item.lastError && (
								<div className="border-t border-brand-200 pt-2" key={item.clientKey}>
									<p>
										{item.front.name} ·{" "}
										{item.nextAt === null ? t("capture.failed") : t("capture.retrying")}
									</p>
									<p className="text-danger-700">{item.lastError}</p>
									{item.nextAt === null && (
										<div className="mt-2 flex gap-2">
											<Button
												size="sm"
												disabled={!online}
												onClick={() => void resolve(item.clientKey, false)}
											>
												{t("common.retry")}
											</Button>
											<Button
												size="sm"
												variant="secondary"
												onClick={() => void resolve(item.clientKey, true)}
											>
												{t("capture.discard")}
											</Button>
										</div>
									)}
								</div>
							),
					)}
				</Card>
			)}
		</>
	);
}
