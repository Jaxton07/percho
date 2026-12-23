import { useCallback, useLayoutEffect, useRef, useState } from "react";

const BOTTOM_SLOP = 2;
const FALLBACK_ANCHORS = 3;

type RowAnchor = { key: string; offset: number };

/** A same-session, in-memory bookmark. Keep it outside ChatView while inspecting a child. */
export type ChatReadingPosition = {
	readonly sessionId: string;
	readonly following: boolean;
	readonly scrollTop: number;
	readonly anchors: readonly RowAnchor[];
};

function gap(scroll: HTMLElement): number {
	return scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop;
}

function visibleAnchors(scroll: HTMLElement, content: HTMLElement, preferred?: HTMLElement): RowAnchor[] {
	const viewport = scroll.getBoundingClientRect();
	const target = preferred?.closest<HTMLElement>("[data-chat-anchor]");
	const anchors: RowAnchor[] = [];
	if (target?.parentElement === content && target.dataset.chatAnchor) {
		anchors.push({
			key: target.dataset.chatAnchor,
			offset: target.getBoundingClientRect().top - viewport.top,
		});
	}
	for (const child of content.children) {
		if (!(child instanceof HTMLElement) || child === target || !child.dataset.chatAnchor) continue;
		const rect = child.getBoundingClientRect();
		if (rect.top >= viewport.bottom) break;
		if (rect.bottom <= viewport.top) continue;
		anchors.push({ key: child.dataset.chatAnchor, offset: rect.top - viewport.top });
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
	const lastTop = useRef(0);
	const [showLatest, setShowLatest] = useState(false);

	const capture = useCallback(
		(preferred?: HTMLElement): ChatReadingPosition => {
			const scroll = scrollRef.current;
			const content = contentRef.current;
			if (!scroll || !content) return position.current;
			return {
				sessionId,
				following: !preferred && position.current.following,
				scrollTop: scroll.scrollTop,
				anchors: visibleAnchors(scroll, content, preferred),
			};
		},
		[sessionId],
	);

	const sync = useCallback(() => {
		const scroll = scrollRef.current;
		const content = contentRef.current;
		if (!scroll || !content) return;
		const bookmark = position.current;
		if (bookmark.following) {
			scroll.scrollTop = scroll.scrollHeight;
		} else {
			let top = bookmark.scrollTop;
			for (const anchor of bookmark.anchors) {
				const row = content.querySelector<HTMLElement>(
					`:scope > [data-chat-anchor="${CSS.escape(anchor.key)}"]`,
				);
				if (!row) continue;
				top =
					scroll.scrollTop +
					row.getBoundingClientRect().top -
					scroll.getBoundingClientRect().top -
					anchor.offset;
				break;
			}
			if (Math.abs(top - scroll.scrollTop) > 0.5) scroll.scrollTop = top;
		}
		lastTop.current = scroll.scrollTop;
		const canReturn = !bookmark.following && gap(scroll) > BOTTOM_SLOP;
		setShowLatest(canReturn);
	}, []);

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
		if (!scroll || Math.abs(scroll.scrollTop - lastTop.current) <= 0.5) return;
		const following = gap(scroll) <= BOTTOM_SLOP;
		if (following && scroll.scrollTop < lastTop.current) {
			// Shrinking the dock or expanding the viewport can clamp an old reading position.
			// An upward scroll landing at the new maximum is not a request to follow.
			sync();
			return;
		}
		lastTop.current = scroll.scrollTop;
		position.current = { ...capture(), following };
		setShowLatest(!following);
	}

	function holdForDisclosure(target: HTMLElement) {
		// The click (including native keyboard activation) precedes the disclosure's layout change.
		position.current = capture(target);
		lastTop.current = position.current.scrollTop;
	}

	const restore = useCallback(
		(bookmark: ChatReadingPosition) => {
			if (bookmark.sessionId !== sessionId) return;
			position.current = bookmark;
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
