import { useEffect, useRef, useState } from "react";
import { missingPreview, wallet } from "../../data/wallet.ts";
import { useT } from "../../i18n/index.tsx";
import { Button } from "../../ui/index.ts";
import { schedulePicture } from "./wallet.ts";

export function WalletPicture({
	token,
	digest,
	position,
	incoming,
	missing,
	onRetry,
}: {
	token: string;
	digest: string;
	position: number;
	incoming: string;
	missing: () => void;
	onRetry: () => void;
}) {
	const t = useT();
	const box = useRef<HTMLDivElement>(null);
	const [near, setNear] = useState(false);
	const [failed, setFailed] = useState(false);
	const [src, setSrc] = useState<string>();
	useEffect(() => {
		const element = box.current;
		if (!element) return;
		const observer = new IntersectionObserver(
			(entries) => setNear(!!entries.at(-1)?.isIntersecting),
			{ rootMargin: "600px" },
		);
		observer.observe(element);
		return () => observer.disconnect();
	}, []);
	useEffect(() => {
		if (!near || failed) return;
		let url: string | undefined;
		const cancel = schedulePicture(async (signal) => {
			try {
				const blob = await wallet.picture({ token, digest }, position, signal);
				if (signal.aborted) return;
				url = URL.createObjectURL(blob);
				setSrc(url);
			} catch (error) {
				if (signal.aborted) return;
				if (missingPreview(error)) missing();
				else setFailed(true);
			}
		});
		return () => {
			cancel();
			if (url) URL.revokeObjectURL(url);
			setSrc(undefined);
		};
	}, [near, failed, token, digest, position, missing]);
	return (
		<div
			ref={box}
			className="grid aspect-[2/1] w-full max-w-64 place-items-center overflow-hidden rounded-lg bg-surface-subtle"
		>
			{failed ? (
				<Button
					size="sm"
					variant="secondary"
					onClick={() => {
						// This button goes away, and a picture cannot hold focus. The record's heading can.
						onRetry();
						setFailed(false);
					}}
				>
					{t("wallet.retry")}
				</Button>
			) : (
				src && (
					<img
						className="size-full min-h-0 object-contain"
						src={src}
						alt={t("wallet.picture", { incoming })}
					/>
				)
			)}
		</div>
	);
}
