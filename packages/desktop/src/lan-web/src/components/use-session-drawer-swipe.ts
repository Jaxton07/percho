import { type RefObject, useEffectEvent, useLayoutEffect } from "react";

type Direction = "open" | "close";
type Swipe = {
	id: number;
	x: number;
	y: number;
	width: number;
	distance: number;
	active: boolean;
	direction: Direction;
};

export function useSessionDrawerSwipe(
	dialog: RefObject<HTMLDialogElement | null>,
	edgeSurface: RefObject<HTMLElement | null> | undefined,
	canOpen: boolean,
	move: (direction: Direction, distance: number) => number,
	finish: (direction: Direction, commit: boolean) => void,
) {
	const findDirection = useEffectEvent((event: TouchEvent, x: number): Direction | undefined => {
		const node = dialog.current;
		if (!node || node.hasAttribute("data-closing") || !(event.target instanceof Element)) return;
		if (node.open) {
			if (node.hasAttribute("data-visible") && node.contains(event.target) && event.target !== node)
				return "close";
			return;
		}
		const surface = edgeSurface?.current;
		if (!canOpen || !surface?.contains(event.target) || event.target.closest("input, textarea, select"))
			return;
		// Measure the actual safe-area inset, independently of any chat padding.
		const edge = Number.parseFloat(getComputedStyle(node).getPropertyValue("--drawer-safe-left"));
		if (x >= edge && x <= edge + 28) return "open";
	});
	const update = useEffectEvent(move);
	const settle = useEffectEvent(finish);

	useLayoutEffect(() => {
		const node = dialog.current;
		if (!node) return;
		const doc = node.ownerDocument;
		let swipe: Swipe | undefined;

		function stop(commit: boolean) {
			const gesture = swipe;
			swipe = undefined;
			doc.removeEventListener("touchmove", drag, true);
			doc.removeEventListener("touchend", end, true);
			if (gesture?.active) settle(gesture.direction, commit);
		}

		function start(event: TouchEvent) {
			if (event.touches.length !== 1) {
				stop(false);
				return;
			}
			if ((window.visualViewport?.scale ?? 1) > 1) return;
			const point = event.touches.item(0);
			if (!point) return;
			const direction = findDirection(event, point.clientX);
			if (!direction) return;
			swipe = {
				id: point.identifier,
				x: point.clientX,
				y: point.clientY,
				width: 0,
				distance: 0,
				active: false,
				direction,
			};
			// Ordinary conversation touches do not install a scroll-blocking listener.
			doc.addEventListener("touchmove", drag, { capture: true, passive: false });
			doc.addEventListener("touchend", end, { capture: true, passive: false });
		}

		function drag(event: TouchEvent) {
			if (!swipe || !event.cancelable || event.touches.length !== 1) {
				stop(false);
				return;
			}
			const point = event.touches.item(0);
			if (point?.identifier !== swipe.id) return;
			const dx = (point.clientX - swipe.x) * (swipe.direction === "open" ? 1 : -1);
			const dy = Math.abs(point.clientY - swipe.y);
			if (!swipe.active) {
				if ((dy > 12 && dy >= dx) || dx < -12) {
					stop(false);
					return;
				}
				if (dx <= 12 || dx <= dy * 1.25) return;
				swipe.active = true;
			}
			event.preventDefault();
			swipe.distance = Math.max(0, dx);
			swipe.width = update(swipe.direction, swipe.distance);
		}

		function end(event: TouchEvent) {
			if (!swipe || !Array.from(event.changedTouches).some(({ identifier }) => identifier === swipe?.id))
				return;
			if (swipe.active) event.preventDefault(); // Do not synthesize a tap on a session or the scrim.
			stop(swipe.width > 0 && swipe.distance >= Math.min(88, swipe.width * 0.28));
		}

		const cancel = () => stop(false);
		doc.addEventListener("touchstart", start, { capture: true, passive: true });
		doc.addEventListener("touchcancel", cancel, { capture: true, passive: true });
		return () => {
			doc.removeEventListener("touchstart", start, true);
			doc.removeEventListener("touchend", end, true);
			doc.removeEventListener("touchcancel", cancel, true);
			doc.removeEventListener("touchmove", drag, true);
		};
	}, [dialog]);
}
