import { type DisplayImage, lanImageUrl } from "@percho/shared";
import { useEffect, useRef, useState } from "react";
import { t } from "../i18n";
import { useLanStore } from "../store";
import { ImageIcon } from "./icons";
import "./image-tiles.css";

function Thumbnail({ path, label }: { path?: string; label: string }) {
	const token = useLanStore((state) => state.token);
	const tile = useRef<HTMLSpanElement>(null);
	const [result, setResult] = useState<{ token: string; url?: string }>();

	useEffect(() => {
		const element = tile.current;
		if (!element || !path || !token) return;
		const controller = new AbortController();
		let url: string | undefined;
		async function load(source: string) {
			try {
				const response = await fetch(source, {
					headers: { Authorization: `Bearer ${token}` },
					cache: "no-store",
					credentials: "omit",
					mode: "same-origin",
					redirect: "error",
					referrerPolicy: "no-referrer",
					signal: controller.signal,
				});
				if (response.status === 401 && !controller.signal.aborted && useLanStore.getState().token === token) {
					useLanStore.getState().logout();
					return;
				}
				if (
					!response.ok ||
					!/^image\/(png|jpeg|gif|webp|bmp)$/.test(response.headers.get("Content-Type") ?? "")
				) {
					await response.body?.cancel();
					if (!controller.signal.aborted) setResult({ token });
					return;
				}
				const blob = await response.blob();
				if (controller.signal.aborted) return;
				url = URL.createObjectURL(blob);
				setResult({ token, url });
			} catch {
				if (!controller.signal.aborted) setResult({ token });
			}
		}
		const observer = new IntersectionObserver(
			(entries) => {
				if (!controller.signal.aborted && entries.some((entry) => entry.isIntersecting)) {
					observer.disconnect();
					void load(path);
				}
			},
			{ rootMargin: "80px" },
		);
		observer.observe(element);
		return () => {
			controller.abort();
			observer.disconnect();
			if (url) URL.revokeObjectURL(url);
		};
	}, [path, token]);

	const current = result?.token === token ? result : undefined;
	const url = current?.url;
	const unavailable = !path || (current && !url);
	const description = unavailable ? `${label} · ${t("chat.imageUnavailable")}` : label;
	return (
		<span ref={tile} className="lan-image-tile" title={unavailable ? description : undefined}>
			{url ? (
				<img
					src={url}
					alt={label}
					decoding="async"
					onError={() => {
						URL.revokeObjectURL(url);
						setResult({ token });
					}}
				/>
			) : (
				<span className="lan-image-fallback" role="img" aria-label={description}>
					<ImageIcon size={18} />
				</span>
			)}
		</span>
	);
}

export function ImageTiles({ images, attachment = false }: { images: DisplayImage[]; attachment?: boolean }) {
	if (!images.length) return null;
	return (
		<div className={`lan-image-tiles${attachment ? " lan-image-attachments" : ""}`}>
			{images.map((image, index) => {
				const path = "data" in image ? lanImageUrl(image.data) : undefined;
				return (
					<Thumbnail
						// biome-ignore lint/suspicious/noArrayIndexKey: ordered attachments may contain identical images
						key={`${index}:${path ?? ""}`}
						path={path}
						label={`${t("chat.imagePlaceholder")} ${index + 1}`}
					/>
				);
			})}
		</div>
	);
}
