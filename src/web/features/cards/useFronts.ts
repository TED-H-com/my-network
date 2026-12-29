import { useEffect, useEffectEvent } from "react";
import { hasOpenDialog } from "../../ui/focus.ts";

function editing(target: EventTarget | null) {
	return (
		target instanceof HTMLElement &&
		(target.isContentEditable || target.matches("input, textarea, [role=textbox]"))
	);
}

export function useFronts(select: (files: File[]) => void) {
	const receive = useEffectEvent(select);
	useEffect(() => {
		function paste(event: ClipboardEvent) {
			const files = event.clipboardData?.files;
			if (
				!files?.length ||
				hasOpenDialog() ||
				editing(event.target) ||
				editing(document.activeElement)
			)
				return;
			event.preventDefault();
			receive(Array.from(files));
		}
		function drag(event: DragEvent) {
			if (event.dataTransfer?.types.includes("Files")) event.preventDefault();
		}
		function drop(event: DragEvent) {
			const files = event.dataTransfer?.files;
			if (!files?.length || event.defaultPrevented) return;
			event.preventDefault();
			if (!hasOpenDialog()) receive(Array.from(files));
		}
		window.addEventListener("paste", paste);
		window.addEventListener("dragover", drag);
		window.addEventListener("drop", drop);
		return () => {
			window.removeEventListener("paste", paste);
			window.removeEventListener("dragover", drag);
			window.removeEventListener("drop", drop);
		};
	}, []);
}

export async function readablePhoto(file: File) {
	// Limit batch imports to raster formats understood by both the browser
	// and the server. A claimed MIME type alone cannot validate the contents.
	if (!/^image\/(jpeg|png|webp|avif|gif|heic|heif|tiff)$/.test(file.type)) return false;
	try {
		const image = await createImageBitmap(file);
		const pixels = image.height * image.width;
		image.close();
		return pixels <= 80_000_000;
	} catch {
		return false;
	}
}
