import { type ReactNode, type RefObject, useLayoutEffect, useRef, useState } from "react";
import { t } from "../i18n";
import "./session-drawer.css";
import { useSessionDrawerSwipe } from "./use-session-drawer-swipe";

function clearDrag(node: HTMLDialogElement) {
	delete node.dataset.dragging;
	node.style.removeProperty("--drawer-translation");
	node.style.removeProperty("--drawer-opacity");
}

export function SessionDrawer({
	open,
	onClose,
	edgeSurface,
	onEdgeOpen,
	footer,
	children,
}: {
	open: boolean;
	onClose: () => void;
	edgeSurface?: RefObject<HTMLElement | null>;
	onEdgeOpen?: () => void;
	footer: ReactNode;
	children: ReactNode;
}) {
	const dialog = useRef<HTMLDialogElement>(null);
	const heading = useRef<HTMLHeadingElement>(null);
	const body = useRef<HTMLDivElement>(null);
	const backdropPressed = useRef(false);
	const [preview, setPreview] = useState(false);

	useLayoutEffect(() => {
		const node = dialog.current;
		if (!node) return;
		if (open) {
			if (!node.open) node.showModal();
			// Establish the starting frame: either offscreen or the final drag position.
			node.getBoundingClientRect();
			node.dataset.visible = "";
			clearDrag(node);
			heading.current?.focus({ preventScroll: true });
		} else if (node.hasAttribute("data-visible")) {
			node.close();
			delete node.dataset.visible;
			clearDrag(node);
		}
	}, [open]);

	async function dismiss() {
		const node = dialog.current;
		if (!node?.open || node.hasAttribute("data-closing")) return;
		const wasOpen = node.hasAttribute("data-visible");
		node.getBoundingClientRect();
		node.dataset.closing = "";
		if (body.current) body.current.inert = true;
		delete node.dataset.visible;
		clearDrag(node);
		const movement = node
			.getAnimations()
			.find((animation) => "transitionProperty" in animation && animation.transitionProperty === "transform");
		if (movement) await movement.finished.catch(() => {});
		if (!node.isConnected || !node.open) return;
		node.close();
		delete node.dataset.closing;
		setPreview(false);
		if (wasOpen) onClose();
	}

	useSessionDrawerSwipe(
		dialog,
		edgeSurface,
		!open && Boolean(onEdgeOpen),
		(direction, distance) => {
			const node = dialog.current;
			if (!node || node.hasAttribute("data-closing")) return 0;
			if (direction === "open" && !node.open) {
				if (!onEdgeOpen || open) return 0;
				node.showModal();
				setPreview(true);
			}
			if (!node.open) return 0;
			const width = node.offsetWidth;
			const exposed = Math.min(width, direction === "open" ? distance : Math.max(0, width - distance));
			node.dataset.dragging = "";
			node.style.setProperty("--drawer-translation", `${exposed - width}px`);
			node.style.setProperty("--drawer-opacity", String(exposed / width));
			return width;
		},
		(direction, commit) => {
			const node = dialog.current;
			if (!node?.hasAttribute("data-dragging")) return;
			if (direction === "open") {
				if (commit && onEdgeOpen) {
					setPreview(false);
					onEdgeOpen();
				} else void dismiss();
			} else if (commit) void dismiss();
			else {
				node.getBoundingClientRect();
				clearDrag(node);
			}
		},
	);

	return (
		// biome-ignore lint/a11y/useKeyWithClickEvents: The native dialog uses onCancel for Escape; row buttons already support keyboard activation.
		<dialog
			id="lan-session-menu"
			aria-labelledby="lan-session-menu-title"
			className="session-drawer"
			ref={dialog}
			onCancel={(event) => {
				event.preventDefault();
				void dismiss();
			}}
			onPointerDown={(event) => {
				if (event.isPrimary) backdropPressed.current = event.target === event.currentTarget;
			}}
			onClick={(event) => {
				if (backdropPressed.current && event.target === event.currentTarget) void dismiss();
				if (event.target instanceof Element && event.target.closest("[data-lan-session-select]"))
					void dismiss();
				backdropPressed.current = false;
			}}
		>
			<div className="session-drawer-surface">
				<h2 id="lan-session-menu-title" ref={heading} tabIndex={-1}>
					{t("list.title")}
				</h2>
				<div className="session-drawer-body" ref={body} inert={!open}>
					{(open || preview) && children}
				</div>
				<div className="session-drawer-footer">{footer}</div>
			</div>
		</dialog>
	);
}
