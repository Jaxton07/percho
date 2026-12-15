import { useEffect, useRef, useState } from "react";
import { ImagePreviewOverlay } from "../ImagePreview";
import { useImageMenu } from "../use-image-menu";

type Still = { src: string; seconds: number; label: string; save: () => void };

// A separate decoder avoids seeking or pausing the visible player. Keep only four bounded JPEGs.
export function AutomaticFrames({
	url,
	format,
	jump,
	onPoster,
}: {
	onPoster: (src: string | undefined) => void;
	url: string;
	format: (at: number) => string;
	jump: (at: number) => void;
}) {
	const anchor = useRef<HTMLDivElement>(null);
	const [frames, setFrames] = useState<Still[]>([]);
	const [index, show] = useState<number | null>(null);
	useEffect(() => {
		const root = anchor.current;
		if (!root) return;
		let disposed = false;
		const video = document.createElement("video");
		const canvas = document.createElement("canvas");
		const captured: Still[] = [];
		let timer: ReturnType<typeof setTimeout>;
		function stop() {
			if (disposed) return;
			disposed = true;
			clearTimeout(timer);
			video.onloadedmetadata = video.onseeked = video.onerror = null;
			video.removeAttribute("src");
			video.load();
			canvas.width = 0;
		}
		function next() {
			if (disposed) return;
			if (captured.length === 4) {
				setFrames(captured);
				onPoster(captured[2]?.src);
				stop();
			} else video.currentTime = video.duration * (0.14 + captured.length * 0.26);
		}
		function capture() {
			try {
				const ctx = canvas.getContext("2d");
				if (!ctx) return stop();
				ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
				const seconds = video.currentTime;
				canvas.toBlob(
					(blob) => {
						if (disposed || !blob) return;
						const src = URL.createObjectURL(blob);
						captured.push({
							src,
							seconds,
							label: format(seconds),
							save() {
								const link = document.createElement("a");
								link.download = `frame-${seconds.toFixed(2)}.jpg`;
								link.href = src;
								link.click();
							},
						});
						next();
					},
					"image/jpeg",
					0.9,
				);
			} catch {
				stop();
			}
		}
		const observer = new IntersectionObserver((entries) => {
			if (!entries.some((e) => e.isIntersecting) || disposed) return;
			observer.disconnect();
			timer = setTimeout(stop, 15000);
			video.muted = true;
			video.crossOrigin = "anonymous";
			video.preload = "metadata";
			video.onloadedmetadata = () => {
				if (!Number.isFinite(video.duration) || video.duration < 1 || !video.videoWidth || !video.videoHeight)
					return stop();
				const scale = Math.min(1, 1280 / Math.max(video.videoWidth, video.videoHeight));
				canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
				canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
				video.onseeked = capture;
				next();
			};
			video.onerror = stop;
			video.src = url;
		});
		observer.observe(root.parentElement ?? root);
		return () => {
			onPoster(undefined);
			observer.disconnect();
			stop();
			for (const frame of captured) URL.revokeObjectURL(frame.src);
		};
	}, [url, format, onPoster]);
	return (
		<div ref={anchor} className={frames.length ? "media-stills" : "hidden"}>
			{frames.map((frame, i) => (
				<StillTile key={frame.src} frame={frame} open={() => show(i)} jump={jump} />
			))}
			{index !== null && (
				<ImagePreviewOverlay sources={frames} initialIndex={index} onClose={() => show(null)} />
			)}
		</div>
	);
}

function StillTile({ frame, open, jump }: { frame: Still; open: () => void; jump: (at: number) => void }) {
	const copy = useImageMenu(frame.src);
	return (
		<div className="relative">
			<button type="button" className="media-picture" onClick={open} onContextMenu={copy.onContextMenu}>
				<img src={frame.src} alt={frame.label} />
			</button>
			{copy.menu}
			<button
				type="button"
				data-time={frame.seconds}
				className="media-time"
				onClick={() => jump(frame.seconds)}
			>
				▶ {frame.label}
			</button>
		</div>
	);
}
