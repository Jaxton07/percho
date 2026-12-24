import { useCallback, useLayoutEffect, useRef, useState } from "react";

const BOTTOM_SLOP = 2;
const SCROLL_SLOP = 0.5;
const FALLBACK_ANCHORS = 3;

type RowAnchor = { key: string; offset: number };
type ScrollBounds = { rawTop: number; top: number; max: number };

/** A same-session, in-memory bookmark. Keep it outside ChatView while inspecting a child. */
export type ChatReadingPosition = {
	readonly sessionId: string;
	readonly following: boolean;
	readonly scrollTop: number;
	readonly anchors: readonly RowAnchor[];
};

function clampTop(top: number, max: number): number {
	return Math.max(0, Math.min(top, max));
}

function scrollBounds(scroll: HTMLElement): ScrollBounds {
	const max = Math.max(0, scroll.scrollHeight - scroll.clientHeight);
	const rawTop = scroll.scrollTop;
	return { rawTop, top: clampTop(rawTop, max), max };
}

function visibleAnchors(
	scroll: HTMLElement,
	content: HTMLElement,
	{ rawTop, top }: ScrollBounds,
	preferred?: HTMLElement,
): RowAnchor[] {
	const viewport = scroll.getBoundingClientRect();
	// WebKit can report an offset outside the scroll range during an elastic gesture.
	const viewportTop = viewport.top + top - rawTop;
	const viewportBottom = viewport.bottom + top - rawTop;
	const target = preferred?.closest<HTMLElement>("[data-chat-anchor]");
	const anchors: RowAnchor[] = [];
	if (target?.parentElement === content && target.dataset.chatAnchor) {
		anchors.push({
			key: target.dataset.chatAnchor,
			offset: target.getBoundingClientRect().top - viewportTop,
		});
	}
	for (const child of content.children) {
		if (!(child instanceof HTMLElement) || child === target || !child.dataset.chatAnchor) continue;
		const rect = child.getBoundingClientRect();
		if (rect.top >= viewportBottom) break;
		if (rect.bottom <= viewportTop) continue;
		anchors.push({ key: child.dataset.chatAnchor, offset: rect.top - viewportTop });
		if (anchors.length >= FALLBACK_ANCHORS) break;
	}
	return anchors;
}

export function useChatReading(sessionId: string, ready: boolean, initial?: ChatReadingPosition) {
	const scrollRef = useRef<HTMLDivElement>(null);
	const contentRef = useRef<HTMLDivElement>(null);
	const position = useRef<ChatReadingPosition>(
		initial?.sessionId === sessionId ? initial : { sessionId, following: true, scrollTop: 0, anchors: [] },
	);
	const lastScroll = useRef<ScrollBounds | null>(null);
	const [showLatest, setShowLatest] = useState(false);

	const capture = useCallback(
		(preferred?: HTMLElement): ChatReadingPosition => {
			const scroll = scrollRef.current;
			const content = contentRef.current;
			if (!scroll || !content) return position.current;
			const bounds = scrollBounds(scroll);
			return {
				sessionId,
				following: !preferred && position.current.following,
				scrollTop: bounds.top,
				anchors: visibleAnchors(scroll, content, bounds, preferred),
			};
		},
		[sessionId],
	);

	const trackScroll = useCallback(
		(scroll: HTMLElement, content: HTMLElement, bounds: ScrollBounds) => {
			const last = lastScroll.current;
			const { top, max } = bounds;
			// If a resize shortened the range, being clamped to the new end isn't a gesture.
			if (!last || Math.abs(top - clampTop(last.top, max)) <= SCROLL_SLOP) return false;
			// A streamed append may extend the range before the scroll event reaches us.
			const following = max - top <= BOTTOM_SLOP || (top > last.top && top >= last.max);
			lastScroll.current = bounds;
			position.current = {
				sessionId,
				following,
				scrollTop: top,
				anchors: visibleAnchors(scroll, content, bounds),
			};
			return true;
		},
		[sessionId],
	);

	const sync = useCallback(() => {
		const scroll = scrollRef.current;
		const content = contentRef.current;
		if (!scroll || !content) return;
		let bounds = scrollBounds(scroll);
		// A layout effect can run before the browser dispatches the pending native scroll event.
		// Don't pull that gesture back to the previous position on a streaming render.
		const moved = trackScroll(scroll, content, bounds);
		const bookmark = position.current;
		if (bookmark.following || !moved) {
			let target = bookmark.following ? bounds.max : bookmark.scrollTop;
			if (!bookmark.following) {
				for (const anchor of bookmark.anchors) {
					const row = content.querySelector<HTMLElement>(
						`:scope > [data-chat-anchor="${CSS.escape(anchor.key)}"]`,
					);
					if (!row) continue;
					target =
						bounds.rawTop +
						row.getBoundingClientRect().top -
						scroll.getBoundingClientRect().top -
						anchor.offset;
					break;
				}
			}
			target = clampTop(target, bounds.max);
			// Even a redundant scrollTop write can interrupt native momentum.
			const slop = bookmark.following ? BOTTOM_SLOP : SCROLL_SLOP;
			if (Math.abs(target - bounds.top) > slop) {
				scroll.scrollTop = target;
				bounds = scrollBounds(scroll);
			}
		}
		lastScroll.current = bounds;
		setShowLatest(!bookmark.following && bounds.max - bounds.top > BOTTOM_SLOP);
	}, [trackScroll]);

	// After React replaces a baseline, restore by stable row key before the browser paints.
	useLayoutEffect(sync);
	useLayoutEffect(() => {
		if (!ready) return;
		const scroll = scrollRef.current;
		const content = contentRef.current;
		if (!scroll || !content) return;
		const observer = new ResizeObserver(sync);
		observer.observe(scroll); // keyboard and viewport
		// Dock clearance only changes padding. The default content-box observation misses it.
		observer.observe(content, { box: "border-box" });
		return () => observer.disconnect();
	}, [ready, sync]);

	function onScroll() {
		const scroll = scrollRef.current;
		const content = contentRef.current;
		if (!scroll || !content) return;
		const bounds = scrollBounds(scroll);
		if (!trackScroll(scroll, content, bounds)) return;
		if (position.current.following && bounds.max - bounds.top > BOTTOM_SLOP) sync();
		else setShowLatest(!position.current.following);
	}

	function holdForDisclosure(target: HTMLElement) {
		// The click (including native keyboard activation) precedes the disclosure's layout change.
		position.current = capture(target);
		if (scrollRef.current) lastScroll.current = scrollBounds(scrollRef.current);
	}

	const restore = useCallback(
		(bookmark: ChatReadingPosition) => {
			if (bookmark.sessionId !== sessionId) return;
			position.current = bookmark;
			lastScroll.current = null;
			sync();
		},
		[sessionId, sync],
	);

	function goLatest() {
		restore({ sessionId, following: true, scrollTop: 0, anchors: [] });
		scrollRef.current?.focus({ preventScroll: true });
	}

	return { scrollRef, contentRef, capture, restore, onScroll, holdForDisclosure, showLatest, goLatest };
}
