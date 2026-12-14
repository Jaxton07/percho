import { type DisplayImage, type ImageInput, isReferenceImage } from "@percho/shared";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useT } from "../../i18n";
import { ChevronRightIcon, CloseIcon, DownloadIcon, ErrorCircleIcon } from "../icons";
import { subscribeImageInvalidation } from "./history-image/image-invalidation";
import { imageReader } from "./history-image/image-reader";
import { useImageMenu } from "./use-image-menu";

export function imageSrc(image: ImageInput): string {
	return `data:${image.mimeType};base64,${image.data}`;
}

/**
 * 用户消息、工具图片与 Markdown 图片共用预览，支持缩放和切换原图。
 * Portal 到 body：预览若挂在滚动容器（relative z-10，自成 stacking context）内，
 * fixed z-50 逃不出该 context，「回到底部」按钮（同级 z-10、DOM 靠后）会盖住预览图；
 * body 层 z-50 位于根 stacking context，遮罩永远全局顶层。
 */
export function ImagePreviewOverlay({
	image,
	images,
	initialIndex = 0,
	sources,
	onClose,
	resolveImage = imageReader.read,
}: {
	/** 单图调用（Composer / UI 插件）用 image；多图传 images */
	image?: DisplayImage;
	images?: DisplayImage[];
	resolveImage?: (image: DisplayImage, signal?: AbortSignal) => Promise<ImageInput>;
	initialIndex?: number;
	sources?: { src: string; save: () => void }[];
	onClose: () => void;
}) {
	const t = useT();
	const list = images ?? (image ? [image] : []);
	const count = sources?.length ?? list.length;
	const [zoom, setZoom] = useState(false);
	const box = useRef<HTMLDialogElement>(null);
	useEffect(() => {
		const dialog = box.current;
		const trigger = document.activeElement;
		dialog?.showModal();
		return () => {
			dialog?.close();
			if (trigger instanceof HTMLElement) trigger.focus({ preventScroll: true });
		};
	}, []);
	const [index, setIndex] = useState(() => Math.min(initialIndex, count - 1));
	// onClose 多为内联箭头（每次渲染新引用）：存 ref，keydown 监听不随父组件重渲染重挂
	const current = list[index];
	const [resolved, setResolved] = useState<{ image: DisplayImage; src: string } | null>(null);
	const [failed, setFailed] = useState(false);
	// 切换图片时清除上一张的解码失败。
	// biome-ignore lint/correctness/useExhaustiveDependencies: 仅在图片变化时重置
	useEffect(() => {
		setFailed(false);
		setZoom(false);
	}, [current, index]);
	useEffect(() => {
		if (!current || !isReferenceImage(current)) return;
		let disposed = false;
		const controller = new AbortController();
		let url: string | null = null;
		setFailed(false);
		if (!resolveImage) {
			setFailed(true);
			return;
		}
		const unsubscribe = subscribeImageInvalidation(current, () => {
			disposed = true;
			controller.abort();
			if (url) {
				URL.revokeObjectURL(url);
				url = null;
			}
			setResolved(null);
			setFailed(true);
		});
		void Promise.resolve()
			.then(() => {
				if (disposed) throw new Error("Image preview source was invalidated");
				return resolveImage(current, controller.signal);
			})
			.then((image) => {
				if (disposed) return;
				const bytes = Uint8Array.from(atob(image.data), (char) => char.charCodeAt(0));
				url = URL.createObjectURL(new Blob([bytes], { type: image.mimeType }));
				setResolved({ image: current, src: url });
			})
			.catch(() => {
				if (!disposed) setFailed(true);
			});
		return () => {
			disposed = true;
			unsubscribe();
			controller.abort();
			if (url) URL.revokeObjectURL(url);
		};
	}, [current, resolveImage]);
	const onCloseRef = useRef(onClose);
	onCloseRef.current = onClose;

	useEffect(() => {
		const onKeyDown = (e: KeyboardEvent) => {
			// 焦点可能仍在 Composer 输入框：拦下默认行为，避免 ←/→ 同时移动输入光标
			if (box.current?.querySelector('[role="menu"]')) return;
			if (e.key === "Escape") {
				e.preventDefault();
				onCloseRef.current();
			} else if (e.key === "ArrowLeft") {
				e.preventDefault();
				setIndex((i) => Math.max(0, i - 1));
			} else if (e.key === "ArrowRight") {
				e.preventDefault();
				setIndex((i) => Math.min(count - 1, i + 1));
			}
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [count]);

	const src = sources
		? sources[index]?.src
		: !current
			? null
			: isReferenceImage(current)
				? resolved?.image === current
					? resolved.src
					: null
				: imageSrc(current);

	const copy = useImageMenu(failed || !src ? null : (current ?? src));
	if (!count || (!current && !sources)) return null;
	return createPortal(
		// biome-ignore lint/a11y/useKeyWithClickEvents: Escape and the close button handle keyboard dismissal.
		<dialog
			ref={box}
			data-image-preview="open"
			className="fixed inset-0 m-0 h-screen w-screen max-w-none max-h-none bg-black/90 text-white backdrop:bg-transparent"
			onCancel={(e) => e.preventDefault()}
			onClick={(e) => {
				if (e.target === e.currentTarget) onClose();
			}}
		>
			<div className="flex h-full flex-col pointer-events-none">
				<div className="pointer-events-auto flex items-center justify-end gap-2 p-3 text-ui-14">
					{src &&
						!failed &&
						(sources ? (
							<button type="button" title={t("media.save")} onClick={sources[index]?.save}>
								<DownloadIcon size={18} />
							</button>
						) : (
							<a download="image" href={src} title={t("media.save")}>
								<DownloadIcon size={18} />
							</a>
						))}
					<button
						type="button"
						className="grid size-8 place-items-center rounded-lg hover:bg-white/10"
						title={t("media.close")}
						aria-label={t("media.close")}
						onClick={onClose}
					>
						<CloseIcon size={12} />
					</button>
				</div>
				<div className="flex flex-1 min-h-0 overflow-auto pointer-events-auto relative">
					<button
						type="button"
						tabIndex={-1}
						aria-label={t("media.close")}
						className="absolute inset-0"
						onClick={onClose}
					/>
					{src && !failed ? (
						<button
							type="button"
							onContextMenu={copy.onContextMenu}
							className="relative m-auto shrink-0"
							onClick={() => setZoom((v) => !v)}
						>
							<img
								src={src}
								alt={t("message.image")}
								className={
									zoom
										? "w-[160vw] max-w-none cursor-zoom-out"
										: "max-w-[92vw] max-h-[78vh] object-contain cursor-zoom-in"
								}
								decoding="async"
								onError={() => setFailed(true)}
							/>
						</button>
					) : (
						<span className="m-auto flex items-center gap-2 text-ui-13 text-white/80">
							{failed && (
								<span className="error-note-sev text-err">
									<ErrorCircleIcon />
								</span>
							)}
							{t(failed ? "message.imageLoadError" : "message.imagePending")}
						</span>
					)}
				</div>
				{count > 1 && (
					<div className="pointer-events-auto flex justify-center items-center gap-5 p-4 text-ui-13">
						<button
							type="button"
							disabled={index === 0}
							className="disabled:opacity-40"
							aria-label={t("media.prev")}
							onClick={() => setIndex(index - 1)}
						>
							<ChevronRightIcon className="rotate-180" />
						</button>
						{index + 1} / {count}
						<button
							type="button"
							disabled={index === count - 1}
							className="disabled:opacity-40"
							aria-label={t("media.next")}
							onClick={() => setIndex(index + 1)}
						>
							<ChevronRightIcon />
						</button>
					</div>
				)}
			</div>
			{copy.menu}
		</dialog>,
		document.body,
	);
}
