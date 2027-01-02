import { PlayIcon } from "@icons";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { ImagePreviewOverlay } from "../ImagePreview";
import { useImageMenu } from "../use-image-menu";
import { type Preview, samplePositions, videoPreviews } from "./video-preview";

type Still = { src: string; seconds: number; label: string; save: () => void };
export function AutomaticFrames({
	url,
	cacheKey,
	cacheOnly,
	format,
	jump,
	onPoster,
}: {
	onPoster: (src: string | undefined) => void;
	url: string;
	cacheKey: string;
	cacheOnly: boolean;
	format: (at: number) => string;
	jump: (at: number) => void;
}) {
	const anchor = useRef<HTMLDivElement>(null);
	const [preview, setPreview] = useState<Preview>();
	const [index, show] = useState<number | null>(null);
	useLayoutEffect(() => {
		function notify(value: Preview) {
			setPreview(value);
			onPoster(value.poster);
		}
		// Acquire a hit before the first paint. Only start new work once the player is visible.
		let unsubscribe = videoPreviews.subscribe(cacheKey, notify);
		const root = anchor.current;
		let observer: IntersectionObserver | undefined;
		if (!unsubscribe && !cacheOnly && root) {
			observer = new IntersectionObserver((entries) => {
				if (!observer || !entries.some((e) => e.isIntersecting)) return;
				observer.disconnect();
				observer = undefined;
				unsubscribe = videoPreviews.subscribe(cacheKey, notify, url);
			});
			observer.observe(root.parentElement ?? root);
		}
		return () => {
			observer?.disconnect();
			observer = undefined;
			unsubscribe?.();
			onPoster(undefined);
		};
	}, [cacheKey, url, cacheOnly, onPoster]);
	const frames = useMemo(
		() =>
			preview?.frames?.map(({ src, seconds }) => ({
				src,
				seconds,
				label: format(seconds),
				save() {
					const link = document.createElement("a");
					link.download = `frame-${seconds.toFixed(2)}.jpg`;
					link.href = src;
					link.click();
				},
			})),
		[preview, format],
	);

	// Reserve the final grid from the first paint. A failed decoder leaves the standalone player.
	if (frames?.length === 0) return null;
	return (
		<div ref={anchor} className="media-stills" data-deferred={(cacheOnly && !preview) || undefined}>
			{frames
				? frames.map((frame, i) => (
						<StillTile key={frame.src} frame={frame} open={() => show(i)} jump={jump} />
					))
				: samplePositions.map((position) => (
						<div key={position} className="media-still-placeholder" aria-hidden="true" />
					))}
			{frames && index !== null && (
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
				<PlayIcon size={10} className="mr-1 inline-block align-baseline" />
				{frame.label}
			</button>
		</div>
	);
}
