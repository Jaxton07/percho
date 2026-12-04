import { type ReactNode, useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { useT } from "../../../i18n";
import { CloseIcon } from "../../icons";

export function DetailDialog({
	name,
	onClose,
	returnFocus,
	children,
}: {
	name: string;
	onClose: () => void;
	returnFocus: HTMLElement | null;
	children: ReactNode;
}) {
	const t = useT();
	const closeRef = useRef<HTMLButtonElement>(null);
	const dialogRef = useRef<HTMLDivElement>(null);
	const close = useRef(onClose);
	close.current = onClose;
	useEffect(() => {
		closeRef.current?.focus();
		const onKey = (event: KeyboardEvent) => {
			if (event.key === "Escape") {
				event.preventDefault();
				event.stopPropagation();
				close.current();
			}
			if (event.key !== "Tab" || !dialogRef.current) return;
			const items = [
				...dialogRef.current.querySelectorAll<HTMLElement>(
					'button:not([disabled]), input:not([disabled]), select:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])',
				),
			];
			const first = items[0];
			const last = items[items.length - 1];
			if (!first || !last) {
				event.preventDefault();
				return;
			}
			if (
				event.shiftKey &&
				(document.activeElement === first || !dialogRef.current.contains(document.activeElement))
			) {
				event.preventDefault();
				last.focus();
			} else if (
				!event.shiftKey &&
				(document.activeElement === last || !dialogRef.current.contains(document.activeElement))
			) {
				event.preventDefault();
				first.focus();
			}
		};
		document.addEventListener("keydown", onKey, true);
		return () => {
			document.removeEventListener("keydown", onKey, true);
			returnFocus?.focus();
		};
	}, [returnFocus]);
	return createPortal(
		<div className="fixed inset-0 z-50 flex items-center justify-center p-6">
			<button
				type="button"
				aria-label={t("settings.extensions.card.close")}
				className="absolute inset-0 bg-overlay/20"
				onClick={onClose}
			/>
			<div
				ref={dialogRef}
				role="dialog"
				aria-modal="true"
				aria-label={name}
				className="relative z-10 flex h-[480px] max-h-[calc(100dvh-48px)] w-[560px] max-w-full flex-col overflow-hidden rounded-2xl bg-surface shadow-dialog"
			>
				<div className="flex shrink-0 items-start justify-between gap-3 px-5 pt-5 pb-3">
					<h3 className="break-all text-ui-15 font-medium">{name}</h3>
					<button
						ref={closeRef}
						type="button"
						className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-ink-dim hover:bg-hover focus-visible:outline-2 focus-visible:outline-ink-faint"
						aria-label={t("settings.extensions.card.close")}
						onClick={onClose}
					>
						<CloseIcon size={14} />
					</button>
				</div>
				<section
					aria-label={name}
					// biome-ignore lint/a11y/noNoninteractiveTabindex: 只读详情也需要键盘焦点，以便使用 PageUp/PageDown 滚动。
					tabIndex={0}
					className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 pb-5 outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ink-faint"
				>
					{children}
				</section>
			</div>
		</div>,
		document.body,
	);
}
