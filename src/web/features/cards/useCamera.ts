import { useCallback, useLayoutEffect, useRef, useState } from "react";

interface Attempt {
	video: HTMLVideoElement;
	stream?: MediaStream;
}

function stopTracks(stream: MediaStream) {
	for (const track of stream.getTracks()) track.stop();
}

export function useCamera() {
	const video = useRef<HTMLVideoElement>(null);
	// Keep the element even after React detaches its ref. A late permission
	// answer must never attach to a newer attempt on the same element.
	const current = useRef<Attempt | null>(null);
	const [phase, setPhase] = useState<"setup" | "playing" | "stopped">("setup");
	const [starting, setStarting] = useState(false);
	const [error, setError] = useState<"permission" | "unavailable">();

	const stop = useCallback(function stop() {
		const attempt = current.current;
		if (!attempt) return;
		current.current = null;
		// A stopped track fires no "ended", so its listener needs no removal.
		if (attempt.stream) stopTracks(attempt.stream);
		attempt.video.srcObject = null;
		setStarting(false);
		setPhase("stopped");
	}, []);

	useLayoutEffect(() => {
		function visibility() {
			if (document.visibilityState === "hidden") stop();
		}
		document.addEventListener("visibilitychange", visibility);
		return () => {
			document.removeEventListener("visibilitychange", visibility);
			stop();
		};
	}, [stop]);

	async function start() {
		if (!video.current) return;
		const attempt: Attempt = { video: video.current };
		current.current = attempt;
		setStarting(true);
		setError(undefined);
		try {
			const stream = await navigator.mediaDevices.getUserMedia({
				audio: false,
				video: {
					facingMode: { ideal: "environment" },
					width: { ideal: 3840 },
					height: { ideal: 2160 },
				},
			});
			if (current.current !== attempt) {
				stopTracks(stream);
				return;
			}
			attempt.stream = stream;
			stream.getVideoTracks()[0]?.addEventListener("ended", stop);
			attempt.video.srcObject = stream;
			await attempt.video.play();
			if (current.current !== attempt) return;
			setStarting(false);
			setPhase("playing");
		} catch (cause) {
			if (current.current !== attempt) return;
			stop();
			setPhase(phase);
			setError(
				cause instanceof DOMException &&
					(cause.name === "NotAllowedError" || cause.name === "SecurityError")
					? "permission"
					: "unavailable",
			);
		}
	}
	return { video, phase, starting, error, start, stop };
}
