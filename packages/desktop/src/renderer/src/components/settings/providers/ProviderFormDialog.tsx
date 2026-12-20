import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useT } from "../../../i18n";
import { CloseButton } from "../../ui/CloseButton";

/** Provider 编辑弹窗外壳：portal 到 body，避开设置弹窗滚动区的 mask 裁剪 */
export function ProviderFormDialog({
	title,
	titleExtra,
	onClose,
	size = "large",
	children,
}: {
	title: string;
	titleExtra?: ReactNode;
	onClose: () => void;
	/** large = 自定义 provider（模型行多）；small = 内置 provider 端点覆写 */
	size?: "large" | "small";
	children: ReactNode;
}) {
	const t = useT();
	const headerRef = useRef<HTMLDivElement>(null);
	const contentRef = useRef<HTMLDivElement>(null);
	const heightRef = useRef<number | null>(null);
	const [height, setHeight] = useState<number | null>(null);

	// 内容变化（如搜索过滤模型）时平滑过渡弹窗高度，而不是硬切
	useLayoutEffect(() => {
		const header = headerRef.current;
		const content = contentRef.current;
		if (!header || !content) return;
		const update = () => {
			const maxHeight = Math.min(680, window.innerHeight - 64);
			// 用 getBoundingClientRect 并向上取整：子元素首行 margin 与小数像素都不应造成 1px 溢出滚动
			const needed = Math.ceil(
				header.getBoundingClientRect().height + content.getBoundingClientRect().height,
			);
			const next = Math.min(needed, maxHeight);
			heightRef.current = next;
			setHeight(next);
		};
		update();
		const observer = new ResizeObserver(update);
		observer.observe(header);
		observer.observe(content);
		window.addEventListener("resize", update);
		return () => {
			observer.disconnect();
			window.removeEventListener("resize", update);
		};
	}, []);

	useEffect(() => {
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key !== "Escape") return;
			event.preventDefault();
			event.stopPropagation();
			onClose();
		};
		document.addEventListener("keydown", onKeyDown, true);
		return () => document.removeEventListener("keydown", onKeyDown, true);
	}, [onClose]);

	return createPortal(
		<div
			className="fixed inset-0 z-[60] flex items-center justify-center bg-ink/20 p-4"
			role="dialog"
			aria-modal="true"
			aria-label={title}
		>
			<button type="button" aria-label={t("common.close")} className="absolute inset-0" onClick={onClose} />
			<div
				className={`relative z-10 flex max-h-[min(680px,calc(100dvh-64px))] max-w-full flex-col overflow-hidden rounded-xl bg-surface shadow-dialog transition-[height] duration-200 ease-out motion-reduce:transition-none ${
					size === "small" ? "w-[540px]" : "w-[720px]"
				}`}
				style={height === null ? undefined : { height }}
			>
				<div ref={headerRef} className="flex shrink-0 items-center justify-between gap-3 px-6 pt-6 pb-3">
					<div className="flex min-w-0 items-center gap-1.5">
						<h3 className="truncate text-ui-15 leading-[calc(1.25_/_0.875)] font-semibold text-ink">
							{title}
						</h3>
						{titleExtra}
					</div>
					<CloseButton onClick={onClose} className="-mr-1" />
				</div>
				<div className="thin-scrollbar min-h-0 flex-1 overflow-y-auto overscroll-contain [scrollbar-gutter:stable]">
					{/* flow-root 让首个子元素的 margin 计入内容高度；右侧少留 4px 给常驻滚动条槽位，内容右缘与标题对齐 */}
					<div ref={contentRef} className="flow-root pr-5 pb-6 pl-6">
						{children}
					</div>
				</div>
			</div>
		</div>,
		document.body,
	);
}
