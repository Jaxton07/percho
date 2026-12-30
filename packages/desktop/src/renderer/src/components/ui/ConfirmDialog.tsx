import { type ReactNode, useEffect, useLayoutEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { CloseIcon } from "../icons";

/**
 * 通用确认弹窗（破坏性操作用）：极淡蒙层 + 细边框卡片（设计稿画板 D ④），点卡片外 / Esc / 右上 ✕ = 取消。
 * 层级 z-[60]：要压过 z-50 的右键菜单（调用方顺序：菜单项 onSelect 先关菜单再开本弹窗）。
 * 文案与动作由调用方给（i18n 在调用侧），本组件不含任何中文。
 */
export function ConfirmDialog({
	title,
	description,
	confirmLabel,
	cancelLabel,
	closeLabel,
	danger = false,
	autoFocusConfirm = false,
	confirmDisabled = false,
	nativeModal = false,
	children,
	onConfirm,
	onCancel,
}: {
	title: string;
	description: string;
	confirmLabel: string;
	cancelLabel: string;
	/** 右上 ✕ 的无障碍标签（默认复用 cancelLabel） */
	closeLabel?: string;
	/** 确认按钮走危险红（删除类操作） */
	danger?: boolean;
	/** 弹窗打开即把焦点给确认按钮（Enter 直接确认）。默认关：破坏性操作不该被一个回车顺手做掉 */
	autoFocusConfirm?: boolean;
	confirmDisabled?: boolean;
	/** A confirmation opened above a native dialog must also be in the top layer. */
	nativeModal?: boolean;
	children?: ReactNode;
	onConfirm: () => void;
	onCancel: () => void;
}) {
	const ref = useRef<HTMLDivElement>(null);
	const confirmRef = useRef<HTMLButtonElement>(null);
	const cancelRef = useRef<HTMLButtonElement>(null);
	const nativeRef = useRef<HTMLDialogElement>(null);
	useLayoutEffect(() => {
		const dialog = nativeRef.current;
		if (!nativeModal || !dialog) return;
		dialog.showModal();
		if (!autoFocusConfirm) cancelRef.current?.focus();
		return () => dialog.close();
	}, [nativeModal, autoFocusConfirm]);

	// 默认焦点（仅 autoFocusConfirm 时）：走显式 focus() 而非 autoFocus 属性——
	// 属性版会被 lint/a11y/noAutofocus 拦，行为也不如这里可控（只在需要时焦点）
	useEffect(() => {
		if (autoFocusConfirm) confirmRef.current?.focus();
	}, [autoFocusConfirm]);

	useEffect(() => {
		if (nativeModal) return;
		const onPointerDown = (e: PointerEvent) => {
			if (ref.current?.contains(e.target as Node)) return;
			onCancel();
		};
		const onKeyDown = (e: KeyboardEvent) => {
			if (e.key === "Escape") onCancel();
		};
		window.addEventListener("pointerdown", onPointerDown, true);
		window.addEventListener("keydown", onKeyDown);
		return () => {
			window.removeEventListener("pointerdown", onPointerDown, true);
			window.removeEventListener("keydown", onKeyDown);
		};
	}, [nativeModal, onCancel]);

	const cardClass =
		"relative w-[392px] max-w-[calc(100vw-32px)] rounded-2xl bg-surface px-[22px] pt-5 pb-4 shadow-dialog";
	const content = (
		<>
			<h2 className="pr-6 text-ui-19 font-bold tracking-[-0.01em] text-ink">{title}</h2>
			<p className="mt-2 text-ui-13 leading-[1.7] text-ink-dim">{description}</p>
			<button
				type="button"
				className="absolute top-4 right-4 flex text-ink-faint transition-colors hover:text-ink-2"
				onClick={onCancel}
				aria-label={closeLabel ?? cancelLabel}
			>
				<CloseIcon size={14} />
			</button>
			{children}
			<div className="mt-[18px] flex justify-end gap-2">
				<button
					ref={cancelRef}
					type="button"
					className="flex h-8 items-center rounded-[9px] px-3.5 text-ui-13 text-ink-dim transition-colors hover:bg-hover hover:text-ink"
					onClick={onCancel}
				>
					{cancelLabel}
				</button>
				<button
					type="button"
					className={`flex h-8 items-center rounded-[9px] px-3.5 text-ui-13 font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
						danger ? "bg-red-600/12 text-red-600 hover:bg-red-600/20" : "bg-ink text-on-ink hover:bg-ink-2"
					}`}
					ref={confirmRef}
					disabled={confirmDisabled}
					onClick={onConfirm}
				>
					{confirmLabel}
				</button>
			</div>
		</>
	);
	return createPortal(
		nativeModal ? (
			<dialog
				ref={nativeRef}
				aria-label={title}
				className="fixed inset-0 m-auto overflow-visible bg-transparent p-0 text-ink backdrop:bg-ink/6"
				onCancel={(event) => {
					event.preventDefault();
					onCancel();
				}}
				onPointerDown={(event) => {
					if (event.target === event.currentTarget) onCancel();
				}}
			>
				<div className={cardClass}>{content}</div>
			</dialog>
		) : (
			// 蒙层用 bg-ink/6（比设置弹窗的 bg-ink/20 淡得多）：只提示「后面不可点」，不暗掉整个界面
			<div className="fixed inset-0 z-[60] flex items-center justify-center bg-ink/6" role="presentation">
				<div ref={ref} role="dialog" aria-modal="true" aria-label={title} className={cardClass}>
					{content}
				</div>
			</div>
		),
		document.body,
	);
}
