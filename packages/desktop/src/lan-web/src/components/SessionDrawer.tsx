import { type PointerEvent, type ReactNode, useLayoutEffect, useRef } from "react";
import { t } from "../i18n";

type Swipe = { id: number; x: number; y: number; width: number; distance: number; active: boolean };

export function SessionDrawer({
	open,
	onClose,
	footer,
	children,
}: {
	open: boolean;
	onClose: () => void;
	footer: ReactNode;
	children: ReactNode;
}) {
	const dialog = useRef<HTMLDialogElement>(null);
	const heading = useRef<HTMLHeadingElement>(null);
	const swipe = useRef<Swipe | null>(null);
	const backdropPressed = useRef(false);

	useLayoutEffect(() => {
		const node = dialog.current;
		if (!open || !node) return;
		node.showModal();
		node.getBoundingClientRect();
		node.dataset.visible = "";
		heading.current?.focus({ preventScroll: true });
		return () => {
			if (node.open) node.close();
		};
	}, [open]);

	function clearDrag(node: HTMLDialogElement) {
		swipe.current = null;
		delete node.dataset.dragging;
		node.style.removeProperty("--drawer-drag");
		node.style.removeProperty("--drawer-opacity");
	}

	async function close() {
		const node = dialog.current;
		if (!node?.open || node.hasAttribute("data-closing")) return;
		node.dataset.closing = "";
		delete node.dataset.visible;
		clearDrag(node);
		const movement = node
			.getAnimations?.()
			.find((animation) => "transitionProperty" in animation && animation.transitionProperty === "transform");
		if (movement) await movement.finished.catch(() => {});
		if (!node.open) return;
		node.close();
		delete node.dataset.closing;
		onClose();
	}

	function move(event: PointerEvent<HTMLDialogElement>) {
		const gesture = swipe.current;
		if (!gesture || gesture.id !== event.pointerId) return;
		const dx = gesture.x - event.clientX;
		const dy = Math.abs(gesture.y - event.clientY);
		if (!gesture.active) {
			if ((dy > 12 && dy >= dx) || dx < -12) {
				swipe.current = null;
				return;
			}
			if (dx <= 12 || dx <= dy * 1.25) return;
			gesture.active = true;
			event.currentTarget.setPointerCapture(event.pointerId);
			event.currentTarget.dataset.dragging = "";
		}
		gesture.distance = Math.min(gesture.width, Math.max(0, dx));
		event.currentTarget.style.setProperty("--drawer-drag", `${-gesture.distance}px`);
		event.currentTarget.style.setProperty("--drawer-opacity", String(1 - gesture.distance / gesture.width));
	}

	function finish(event: PointerEvent<HTMLDialogElement>, dismissed = false) {
		const gesture = swipe.current;
		if (!gesture || gesture.id !== event.pointerId) return;
		if (gesture.active) event.currentTarget.getBoundingClientRect();
		if (dismissed && gesture.distance >= Math.min(88, gesture.width * 0.28)) void close();
		else clearDrag(event.currentTarget);
	}

	return (
		// biome-ignore lint/a11y/useKeyWithClickEvents: The native dialog uses onCancel for Escape; row buttons already support keyboard activation.
		<dialog
			id="lan-session-menu"
			aria-labelledby="lan-session-menu-title"
			className="session-drawer"
			ref={dialog}
			onCancel={(event) => {
				event.preventDefault();
				void close();
			}}
			onPointerDown={(event) => {
				if (!event.isPrimary || event.currentTarget.hasAttribute("data-closing")) return;
				backdropPressed.current = event.target === event.currentTarget;
				if (event.pointerType !== "touch" || backdropPressed.current) return;
				swipe.current = {
					id: event.pointerId,
					x: event.clientX,
					y: event.clientY,
					width: event.currentTarget.clientWidth,
					distance: 0,
					active: false,
				};
			}}
			onPointerMove={move}
			onPointerUp={(event) => finish(event, true)}
			onPointerCancel={(event) => finish(event)}
			onLostPointerCapture={(event) => {
				if (event.target === event.currentTarget) finish(event);
			}}
			onClick={(event) => {
				if (backdropPressed.current && event.target === event.currentTarget) void close();
				if (event.target instanceof Element && event.target.closest("[data-lan-session-select]"))
					void close();
				backdropPressed.current = false;
			}}
		>
			<div className="session-drawer-surface">
				<h2 id="lan-session-menu-title" ref={heading} tabIndex={-1}>
					{t("list.title")}
				</h2>
				<div className="session-drawer-body">{children}</div>
				<div className="session-drawer-footer">{footer}</div>
			</div>
		</dialog>
	);
}
