import { type ReactNode, useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { useT } from "../../../i18n";

export function DetailDrawer({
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
	const drawerRef = useRef<HTMLElement>(null);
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
			if (event.key !== "Tab" || !drawerRef.current) return;
			const items = [
				...drawerRef.current.querySelectorAll<HTMLElement>(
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
				(document.activeElement === first || !drawerRef.current.contains(document.activeElement))
			) {
				event.preventDefault();
				last.focus();
			} else if (
				!event.shiftKey &&
				(document.activeElement === last || !drawerRef.current.contains(document.activeElement))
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
		<div className="fixed inset-0 z-50 flex justify-end">
			<button
				type="button"
				aria-label={t("settings.extensions.card.close")}
				className="absolute inset-0 bg-black/30"
				onClick={onClose}
			/>
			<aside
				ref={drawerRef}
				role="dialog"
				aria-modal="true"
				aria-label={name}
				className="relative z-10 h-full w-[400px] max-w-full overflow-y-auto bg-surface p-5 shadow-pop"
			>
				<div className="flex items-start justify-between gap-3">
					<h3 className="break-all text-ui-15 font-medium">{name}</h3>
					<button
						ref={closeRef}
						type="button"
						className="rounded-lg px-2 py-1 text-ui-12 font-medium text-ink-dim hover:bg-hover disabled:opacity-40"
						aria-label={t("settings.extensions.card.close")}
						onClick={onClose}
					>
						×
					</button>
				</div>
				{children}
			</aside>
		</div>,
		document.body,
	);
}
