import { environmentKey } from "@percho/shared";
import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { useT } from "../../i18n";
import type { ChannelViewTarget } from "../../stores/channel-navigation";
import { ChannelComposer } from "./ChannelComposer";
import { ChannelMessageList } from "./ChannelMessageList";
import { useChannelHistory } from "./use-channel-history";

type VisibleAnchor = { id: string; offset: number };
type ScrollAnchor = {
	id: string | null;
	firstId: string | undefined;
	offset: number;
	height: number;
	top: number;
	ready: boolean;
	loading: boolean;
	frames: number;
	stable: number;
	lastHeight: number;
	lastOffset: number | null;
};

const scrollPositions = new Map<string, { top: number; follow: boolean; anchor: VisibleAnchor | null }>();

function visibleAnchor(element: HTMLElement): VisibleAnchor | null {
	const viewport = element.getBoundingClientRect();
	if (viewport.bottom <= viewport.top) return null;
	const row = Array.from(element.querySelectorAll<HTMLElement>("[data-channel-message-id]")).find((item) => {
		const rect = item.getBoundingClientRect();
		return rect.bottom > rect.top && rect.bottom > viewport.top && rect.top < viewport.bottom;
	});
	const id = row?.dataset.channelMessageId;
	return row && id ? { id, offset: row.getBoundingClientRect().top - viewport.top } : null;
}

function makeAnchor(
	element: HTMLElement,
	visible: VisibleAnchor | null,
	firstId: string | undefined,
	ready: boolean,
): ScrollAnchor {
	return {
		id: visible?.id ?? null,
		firstId,
		offset: visible?.offset ?? 0,
		height: element.scrollHeight,
		top: element.scrollTop,
		ready,
		loading: false,
		frames: 0,
		stable: 0,
		lastHeight: 0,
		lastOffset: null,
	};
}

export function channelTargetKey(target: ChannelViewTarget) {
	return JSON.stringify([
		environmentKey(target.environment),
		target.databaseId,
		target.projectRoot,
		target.topic,
	]);
}

export function ChannelView({ target }: { target: ChannelViewTarget }) {
	const t = useT();
	const history = useChannelHistory(target);
	const scroll = useRef<HTMLElement | null>(null);
	const [scrollElement, setScrollElement] = useState<HTMLElement | null>(null);
	const bindScroll = useCallback((element: HTMLElement | null) => {
		scroll.current = element;
		setScrollElement(element);
	}, []);
	const content = useRef<HTMLDivElement | null>(null);
	const dock = useRef<HTMLDivElement>(null);
	const [dockHeight, setDockHeight] = useState(0);
	const anchor = useRef<ScrollAnchor | null>(null);
	const frame = useRef<number | null>(null);
	const snapshotFrame = useRef<number | null>(null);
	const key = channelTargetKey(target);
	const saved = useRef(scrollPositions.get(key));
	const follow = useRef(saved.current?.follow ?? true);
	const restored = useRef(false);
	const previousTop = useRef(0);
	const messages = useRef(history.messages);
	messages.current = history.messages;

	useLayoutEffect(() => {
		const element = dock.current;
		if (!element) return;
		const measure = () => setDockHeight(element.getBoundingClientRect().height);
		measure();
		const observer = new ResizeObserver(measure);
		observer.observe(element);
		return () => observer.disconnect();
	}, []);

	const captureSnapshot = useCallback(() => {
		const element = scroll.current;
		if (!element || !restored.current) return;
		const pending = anchor.current;
		const previous = scrollPositions.get(key);
		const visible = pending?.id ? { id: pending.id, offset: pending.offset } : visibleAnchor(element);
		scrollPositions.set(key, {
			top: element.scrollTop,
			follow: follow.current,
			anchor: follow.current ? null : (visible ?? previous?.anchor ?? saved.current?.anchor ?? null),
		});
	}, [key]);
	const scheduleSnapshot = useCallback(() => {
		if (snapshotFrame.current !== null) cancelAnimationFrame(snapshotFrame.current);
		snapshotFrame.current = requestAnimationFrame(() => {
			snapshotFrame.current = null;
			captureSnapshot();
		});
	}, [captureSnapshot]);

	const cancelAnchor = useCallback(() => {
		anchor.current = null;
		if (frame.current !== null) cancelAnimationFrame(frame.current);
		frame.current = null;
	}, []);
	const correctAnchor = useCallback(() => {
		const element = scroll.current;
		const current = anchor.current;
		if (!element || !current?.ready || window.getSelection()?.toString()) return;
		const row = Array.from(element.querySelectorAll<HTMLElement>("[data-channel-message-id]")).find(
			(item) => item.dataset.channelMessageId === current.id,
		);
		if (row) {
			const offset = row.getBoundingClientRect().top - element.getBoundingClientRect().top;
			element.scrollTop += offset - current.offset;
			previousTop.current = element.scrollTop;
		} else if (current.id) {
			// The height estimate can put the old message outside the virtual window.
			// Move toward its index until the real row is mounted, then use its rect.
			const index = messages.current.findIndex((message) => message.id === current.id);
			const rows = Array.from(element.querySelectorAll<HTMLElement>("[data-channel-row]"));
			const nearest = rows.reduce<HTMLElement | null>((best, item) => {
				if (
					!best ||
					Math.abs(Number(item.dataset.channelRow) - index) <
						Math.abs(Number(best.dataset.channelRow) - index)
				)
					return item;
				return best;
			}, null);
			if (index >= 0 && nearest) {
				element.scrollTop +=
					nearest.getBoundingClientRect().top -
					element.getBoundingClientRect().top -
					current.offset +
					(index - Number(nearest.dataset.channelRow)) * 100;
				previousTop.current = element.scrollTop;
			}
		}
	}, []);
	const scheduleAnchor = useCallback(() => {
		if (frame.current !== null) return;
		const tick = () => {
			frame.current = null;
			const element = scroll.current;
			const current = anchor.current;
			if (!element || !current?.ready) return;
			correctAnchor();
			const row = Array.from(element.querySelectorAll<HTMLElement>("[data-channel-message-id]")).find(
				(item) => item.dataset.channelMessageId === current.id,
			);
			const offset = row ? row.getBoundingClientRect().top - element.getBoundingClientRect().top : null;
			if (
				offset !== null &&
				Math.abs(offset - current.offset) < 0.5 &&
				current.lastOffset !== null &&
				Math.abs(offset - current.lastOffset) < 0.5 &&
				Math.abs(element.scrollHeight - current.lastHeight) < 0.5
			)
				current.stable++;
			else current.stable = 0;
			current.lastHeight = element.scrollHeight;
			current.lastOffset = offset;
			// Stop polling when stable, but retain the identity anchor for later virtual
			// measurements. Only a new user scroll intent should release that anchor.
			if (++current.frames < 12 && current.stable < 2) frame.current = requestAnimationFrame(tick);
		};
		frame.current = requestAnimationFrame(tick);
	}, [correctAnchor]);

	// biome-ignore lint/correctness/useExhaustiveDependencies: Message changes require following or restoring the older-page anchor.
	useLayoutEffect(() => {
		const element = scroll.current;
		if (!element || !history.page || window.getSelection()?.toString()) return;
		if (!restored.current) {
			// A temporarily empty page must not consume the saved message before history arrives.
			if (saved.current?.anchor && !history.messages.length) return;
			restored.current = true;
			if (saved.current && !follow.current) {
				element.scrollTop = saved.current.top;
				if (saved.current.anchor) {
					anchor.current = makeAnchor(element, saved.current.anchor, undefined, true);
					correctAnchor();
					scheduleAnchor();
				}
			} else element.scrollTop = element.scrollHeight;
		} else if (anchor.current) {
			if (!anchor.current.ready && history.messages[0]?.id === anchor.current.firstId) return;
			if (!anchor.current.ready) {
				anchor.current.ready = true;
				element.scrollTop = anchor.current.top + element.scrollHeight - anchor.current.height;
			}
			correctAnchor();
			scheduleAnchor();
		} else if (follow.current) element.scrollTop = element.scrollHeight;
		previousTop.current = element.scrollTop;
		scheduleSnapshot();
	}, [history.messages, history.page]);

	useLayoutEffect(() => {
		const current = anchor.current;
		if (!current || current.ready) return;
		if (history.loading) current.loading = true;
		else if (current.loading) cancelAnchor();
	}, [history.loading, cancelAnchor]);

	useLayoutEffect(() => {
		const element = scroll.current;
		const inner = content.current;
		if (!element || !inner) return;
		const observer = new ResizeObserver(() => {
			if (anchor.current) {
				correctAnchor();
				scheduleAnchor();
			} else if (restored.current && follow.current && !window.getSelection()?.toString()) {
				element.scrollTop = element.scrollHeight;
				previousTop.current = element.scrollTop;
			}
			scheduleSnapshot();
		});
		observer.observe(inner);
		observer.observe(element);
		const beforeNavigation = (event: Event) => {
			if (event instanceof KeyboardEvent) {
				if (
					!event.metaKey &&
					!event.ctrlKey &&
					!event.altKey &&
					(element.contains(event.target as Node) || !["Enter", " ", "Escape"].includes(event.key))
				)
					return;
			} else if (element.contains(event.target as Node)) return;
			captureSnapshot();
		};
		document.addEventListener("pointerdown", beforeNavigation, true);
		document.addEventListener("keydown", beforeNavigation, true);
		return () => {
			document.removeEventListener("pointerdown", beforeNavigation, true);
			document.removeEventListener("keydown", beforeNavigation, true);
			observer.disconnect();
			// StrictMode replays layout effects on the same mounted instance. Cancel work,
			// not the reading intent: the replay must still restore the saved identity.
			if (frame.current !== null) cancelAnimationFrame(frame.current);
			frame.current = null;
			if (snapshotFrame.current !== null) cancelAnimationFrame(snapshotFrame.current);
			snapshotFrame.current = null;
		};
	}, [correctAnchor, scheduleAnchor, captureSnapshot, scheduleSnapshot]);
	return (
		<div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
			<main
				ref={bindScroll}
				style={{ overflowAnchor: "none" }}
				onWheel={cancelAnchor}
				onPointerDown={cancelAnchor}
				onKeyDown={cancelAnchor}
				onScroll={(event) => {
					const element = event.currentTarget;
					if (element.scrollTop === previousTop.current) return;
					// Restoring into an estimated virtual range can temporarily clamp at the end.
					// That programmatic scroll must not turn a reading anchor into bottom-follow.
					if (anchor.current) {
						previousTop.current = element.scrollTop;
						captureSnapshot();
						scheduleSnapshot();
						return;
					}
					const nearBottom = element.scrollHeight - element.scrollTop - element.clientHeight < 48;
					if (nearBottom) follow.current = true;
					else if (element.scrollTop < previousTop.current) follow.current = false;
					previousTop.current = element.scrollTop;
					captureSnapshot();
					scheduleSnapshot();
				}}
				className="min-h-0 flex-1 overflow-y-auto px-6 pt-8"
			>
				<div ref={content} className="mx-auto max-w-3xl">
					{history.loading && !history.page && (
						<p className="text-ui-12 text-ink-faint">{t("channels.loading")}</p>
					)}
					{!history.connected && <p className="text-ui-12 text-ink-faint">{t("channels.offline")}</p>}
					{history.connected && !history.enabled && !history.error && !history.loading && (
						<p className="text-ui-12 text-ink-faint">{t("channels.disabled")}</p>
					)}
					{history.error && (
						<p className="text-ui-12 text-ink-faint">
							{t("channels.error")}: {history.error}
						</p>
					)}
					{history.hasOlder && (
						<button
							type="button"
							disabled={!history.connected || !history.enabled}
							className="mb-4 text-ui-12 text-ink-faint"
							onClick={() => {
								const element = scroll.current;
								if (element) {
									cancelAnchor();
									follow.current = false;
									anchor.current = makeAnchor(
										element,
										visibleAnchor(element),
										history.messages[0]?.id,
										false,
									);
									captureSnapshot();
								}
								history.loadOlder();
							}}
						>
							{t("channels.more")}
						</button>
					)}
					{history.page && history.messages.length === 0 && (
						<p className="text-ui-12 text-ink-faint">{t("channels.emptyHistory")}</p>
					)}
					<ChannelMessageList target={target} messages={history.messages} scrollElement={scrollElement} />
					{/* Part of the measured content so dock growth preserves bottom-follow without hiding the tail. */}
					<div aria-hidden="true" style={{ height: dockHeight + 16 }} />
				</div>
			</main>
			<div ref={dock} className="pointer-events-none absolute inset-x-0 bottom-0 z-20">
				<ChannelComposer
					target={target}
					disabled={
						!history.connected ||
						!history.enabled ||
						!history.page ||
						history.page.archived ||
						!!history.error
					}
					refresh={history.refresh}
				/>
			</div>
		</div>
	);
}
