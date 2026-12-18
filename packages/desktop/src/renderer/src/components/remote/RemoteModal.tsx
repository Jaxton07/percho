import { type ReactNode, type RefObject, useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { useT } from "../../i18n";
import { SettingsIcon } from "../icons/SettingsIcon";
import "./remote.css";

function canRestoreFocus(element: Element | null | undefined): element is HTMLElement {
	return (
		element instanceof HTMLElement &&
		element.isConnected &&
		element !== document.body &&
		element !== document.documentElement &&
		!element.matches(":disabled") &&
		!element.closest("[inert], [hidden]")
	);
}

/** Capture Escape before any parent dialog and restore the opening control's focus on exit. */
export function RemoteModal({
	title,
	children,
	footer,
	onClose,
	locked = false,
	className = "",
	closeLabel,
	returnFocusRef,
}: {
	title: string;
	children: ReactNode;
	footer: ReactNode;
	onClose: () => void;
	locked?: boolean;
	className?: string;
	closeLabel?: string;
	returnFocusRef?: RefObject<HTMLElement | null>;
}) {
	const ref = useRef<HTMLElement>(null);
	const close = useRef(onClose);
	const lockedRef = useRef(locked);
	close.current = onClose;
	lockedRef.current = locked;
	useEffect(() => {
		const modal = ref.current;
		const previous = returnFocusRef?.current ?? document.activeElement;
		const parent =
			previous?.closest<HTMLElement>('[role="dialog"]') ??
			[...document.querySelectorAll<HTMLElement>('[role="dialog"]')].find(
				(dialog) => dialog !== modal && !dialog.inert,
			);
		const wasInert = parent?.inert;
		if (parent) parent.inert = true;
		const frame = requestAnimationFrame(() => {
			(
				modal?.querySelector<HTMLElement>("[data-initial-focus]") ??
				modal?.querySelector<HTMLElement>("input:not(:disabled)") ??
				modal?.querySelector<HTMLElement>("button:not(:disabled)")
			)?.focus();
		});
		const key = (event: KeyboardEvent) => {
			const dialogs = [...document.querySelectorAll<HTMLElement>('[role="dialog"]')].filter(
				(item) => !item.inert,
			);
			if (dialogs.at(-1) !== ref.current) return;
			if (event.key === "Escape") {
				event.preventDefault();
				event.stopImmediatePropagation();
				if (!lockedRef.current) close.current();
			}
			if (event.key !== "Tab") return;
			const items = [
				...(ref.current?.querySelectorAll<HTMLElement>(
					'button:not(:disabled), input:not(:disabled), select:not(:disabled), summary, [tabindex="0"]',
				) ?? []),
			];
			if (!items.length) {
				event.preventDefault();
				return;
			}
			const index = items.indexOf(document.activeElement as HTMLElement);
			if (event.shiftKey && index <= 0) {
				event.preventDefault();
				items.at(-1)?.focus();
			} else if (!event.shiftKey && (index === -1 || index === items.length - 1)) {
				event.preventDefault();
				items[0]?.focus();
			}
		};
		document.addEventListener("keydown", key, true);
		return () => {
			cancelAnimationFrame(frame);
			document.removeEventListener("keydown", key, true);
			if (parent) parent.inert = !!wasInert;
			const focused = document.activeElement;
			if (canRestoreFocus(focused) && focused !== previous && !modal?.contains(focused)) return;
			if (canRestoreFocus(previous)) {
				previous.focus();
				return;
			}
			if (canRestoreFocus(returnFocusRef?.current)) {
				returnFocusRef.current.focus();
				return;
			}
			const fallback = returnFocusRef
				? ([...document.querySelectorAll("[data-sidebar-primary-actions] button")].find(canRestoreFocus) ??
					document.querySelector("[data-sidebar-toggle]"))
				: document.querySelector(".remote-list-header button:not(:disabled)");
			if (canRestoreFocus(fallback)) fallback.focus();
		};
	}, [returnFocusRef]);
	const t = useT();
	return createPortal(
		// biome-ignore lint/a11y/noStaticElementInteractions: The backdrop offers the same optional dismissal as Escape.
		<div
			className="remote-overlay"
			onMouseDown={(event) => {
				if (event.target === event.currentTarget && !locked) onClose();
			}}
		>
			<section
				ref={ref}
				role="dialog"
				aria-modal="true"
				aria-label={title}
				className={`remote-modal ${className}`}
			>
				<header className="remote-modal-head">
					<h2 className="text-ui-18 font-semibold">{title}</h2>
					<button
						type="button"
						disabled={locked}
						aria-label={closeLabel ?? t("common.cancel")}
						onClick={onClose}
						className="remote-icon focus-visible:outline-2 focus-visible:outline-ink-faint"
					>
						<SettingsIcon name="close" />
					</button>
				</header>
				<div className="remote-modal-body">{children}</div>
				<footer className="remote-modal-footer">{footer}</footer>
			</section>
		</div>,
		document.body,
	);
}
