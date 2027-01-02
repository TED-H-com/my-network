import { useEffect, useState } from "react";
import { badRequest } from "../../../src/shared/errors.ts";

export function PhotoInput({
	id,
	camera = false,
	onSelect,
}: {
	id: string;
	camera?: boolean;
	onSelect: (file: File) => void;
}) {
	return (
		<input
			id={id}
			type="file"
			hidden
			accept="image/*"
			capture={camera ? "environment" : undefined}
			onChange={(event) => {
				const input = event.currentTarget;
				const file = input.files?.[0];
				input.value = "";
				if (file) onSelect(file);
			}}
		/>
	);
}
export function Photo({ blob, alt }: { blob: Blob; alt: string }) {
	const [url, setUrl] = useState("");
	useEffect(() => {
		const src = URL.createObjectURL(blob);
		setUrl(src);
		return () => URL.revokeObjectURL(src);
	}, [blob]);
	return url ? <img className="mn-photo" src={url} alt={alt} /> : null;
}

// Re-encode pixels alone, dropping camera metadata and bounding local storage costs.
export async function preparePhoto(file: File) {
	if (file.size > 32 * 1024 * 1024 || !/^image\/(jpeg|png|webp|avif|heic|heif)$/i.test(file.type))
		throw badRequest("Unsupported photo");
	const image = new Image();
	const url = URL.createObjectURL(file);
	try {
		image.src = url;
		await image.decode();
		const resize = async (size: number, quality: number) => {
			const ratio = Math.min(1, size / Math.max(image.naturalWidth, image.naturalHeight));
			const canvas = document.createElement("canvas");
			canvas.width = Math.max(1, Math.round(image.naturalWidth * ratio));
			canvas.height = Math.max(1, Math.round(image.naturalHeight * ratio));
			const context = canvas.getContext("2d");
			if (!context) throw badRequest("Could not decode image");
			context.fillStyle = "#fff";
			context.fillRect(0, 0, canvas.width, canvas.height);
			context.drawImage(image, 0, 0, canvas.width, canvas.height);
			const pixels = await new Promise<Blob | null>((done) =>
				canvas.toBlob(done, "image/jpeg", quality),
			);
			canvas.width = 0;
			if (!pixels) throw badRequest("Could not resize image");
			return pixels;
		};
		const scan = new File([await resize(2200, 0.94)], "card.jpg", { type: "image/jpeg" });
		const photo = await resize(1500, 0.82);
		if (photo.size > 3_000_000) throw badRequest("Photo too large");
		return { photo, scan };
	} finally {
		URL.revokeObjectURL(url);
	}
}
