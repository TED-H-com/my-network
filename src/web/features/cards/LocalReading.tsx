import { ScanText } from "lucide-react";
import { useState } from "react";
import { blobUrl, type CardDetail } from "../../../shared/api.ts";
import type { CardDraft } from "../../../shared/extraction.ts";
import { useT } from "../../i18n/index.tsx";
import { readingFromPrint } from "../../ocr/fields.ts";
import { Button } from "../../ui/index.ts";
import { Offers } from "./ReadingPanel.tsx";

interface Props {
	card: CardDetail;
	draft: CardDraft;
	onChange: (value: CardDraft) => void;
}

export function LocalReading({ card, draft, onChange }: Props) {
	const t = useT();
	const [progress, setProgress] = useState<number>();
	const [result, setResult] = useState<{ text: string; reading: CardDraft }>();
	const [failed, setFailed] = useState(false);
	async function scan() {
		setProgress(0);
		setFailed(false);
		setResult(undefined);
		try {
			const { readPrint } = await import("../../ocr/recognize.ts");
			const images = await Promise.all(
				card.images.map(async (image) => {
					const response = await fetch(blobUrl(image.croppedSha ?? image.originalSha), {
						mode: "same-origin",
						redirect: "error",
					});
					if (!response.ok) throw new Error("Image unavailable");
					return response.blob();
				}),
			);
			const text = await readPrint(images, setProgress);
			setResult({ text, reading: readingFromPrint(text) });
		} catch {
			setFailed(true);
		} finally {
			setProgress(undefined);
		}
	}
	if (card.processStatus !== "ready" || !card.images.length) return null;
	return (
		<div className="grid gap-2">
			<Button
				variant="secondary"
				leadingIcon={ScanText}
				disabled={progress !== undefined}
				onClick={scan}
			>
				{t("cards.onDevice")}
				{progress !== undefined && ` · ${Math.round(progress * 100)}%`}
			</Button>
			{failed && <p role="alert">{t("cards.localFailure")}</p>}
			{result &&
				(result.text ? (
					<>
						<details className="text-sm">
							<summary className="cursor-pointer py-3 text-brand-700">
								{t("cards.localCheck")}
							</summary>
							<p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{result.text}</p>
						</details>
						<Offers draft={draft} reading={result.reading} onChange={onChange} />
					</>
				) : (
					<p role="status">{t("cards.localEmpty")}</p>
				))}
		</div>
	);
}
