import { type ChannelObservedMessage, environmentKey } from "@percho/shared";
import { useLayoutEffect, useRef, useState } from "react";
import { useT } from "../../i18n";
import type { ChannelViewTarget } from "../../stores/channel-navigation";
import { Markdown } from "../chat/Markdown";
import { ChannelAvatar } from "./ChannelAvatar";

const ESTIMATE = 100;
const OVERSCAN = 1200;

type Props = {
	target: ChannelViewTarget;
	messages: readonly ChannelObservedMessage[];
	scrollElement: HTMLElement | null;
};

export function ChannelMessageList({ target, messages, scrollElement }: Props) {
	const t = useT();
	const list = useRef<HTMLDivElement>(null);
	const heights = useRef(new Map<string, number>());
	const width = useRef(0);
	const identity = `${environmentKey(target.environment)}\0${target.databaseId}\0${target.projectRoot}\0${target.topic}`;
	const cacheIdentity = useRef(identity);
	if (cacheIdentity.current !== identity) {
		cacheIdentity.current = identity;
		heights.current = new Map();
		width.current = 0;
	}
	const [viewport, setViewport] = useState<{ top: number; height: number } | null>(null);
	const [selected, setSelected] = useState<[string, string] | null>(null);
	const [measurement, setMeasurement] = useState(() => ({
		source: heights.current,
		heights: new Map<string, number>(),
	}));
	const measuredHeights = measurement.source === heights.current ? measurement.heights : heights.current;
	const offsets = [0];
	let total = 0;
	for (const message of messages) {
		total += measuredHeights.get(message.id) ?? ESTIMATE;
		offsets.push(total);
	}
	const top = viewport?.top ?? Math.max(0, total - 4000);
	const bottom = top + (viewport?.height || 800);
	let start = 0;
	while (start < messages.length && (offsets[start + 1] ?? total) < top - OVERSCAN) start++;
	let end = start;
	while (end < messages.length && (offsets[end] ?? total) < bottom + OVERSCAN) end++;
	if (selected) {
		const first = messages.findIndex((message) => message.id === selected[0]);
		const last = messages.findIndex((message) => message.id === selected[1]);
		if (first >= 0 && last >= 0) {
			start = Math.min(start, first);
			end = Math.max(end, last + 1);
		}
	}
	start = Math.min(start, messages.length);
	end = Math.min(end, messages.length);

	// biome-ignore lint/correctness/useExhaustiveDependencies: A new target must reset viewport and selection listeners even when messages are reused.
	useLayoutEffect(() => {
		if (!scrollElement) return;
		const update = () => {
			if (!list.current) return;
			const listTop =
				list.current.getBoundingClientRect().top -
				scrollElement.getBoundingClientRect().top +
				scrollElement.scrollTop;
			setViewport({
				top: Math.max(0, scrollElement.scrollTop - listTop),
				height: scrollElement.clientHeight,
			});
		};
		const selectionChanged = () => {
			const selection = window.getSelection();
			if (!selection || selection.isCollapsed || !selection.rangeCount || !list.current) {
				setSelected(null);
				return;
			}
			const range = selection.getRangeAt(0);
			const indices = Array.from(list.current.querySelectorAll<HTMLElement>("[data-channel-row]"))
				.filter((row) => range.intersectsNode(row))
				.map((row) => Number(row.dataset.channelRow));
			const first = messages[indices[0] ?? -1];
			const last = messages[indices[indices.length - 1] ?? -1];
			setSelected(first && last ? [first.id, last.id] : null);
		};
		scrollElement.addEventListener("scroll", update, { passive: true });
		document.addEventListener("selectionchange", selectionChanged);
		const observer =
			typeof ResizeObserver === "undefined"
				? null
				: new ResizeObserver(() => {
						if (scrollElement.clientHeight) update();
					});
		observer?.observe(scrollElement);
		return () => {
			observer?.disconnect();
			scrollElement.removeEventListener("scroll", update);
			document.removeEventListener("selectionchange", selectionChanged);
		};
	}, [scrollElement, identity, messages]);

	// biome-ignore lint/correctness/useExhaustiveDependencies: Reobserve when the rendered window or target changes.
	useLayoutEffect(() => {
		const element = list.current;
		if (!element) return;
		const measure = () => {
			const currentWidth = element.getBoundingClientRect().width;
			if (!currentWidth) return;
			let changed = false;
			if (width.current && width.current !== currentWidth) {
				heights.current.clear();
				changed = true;
			}
			width.current = currentWidth;
			for (const row of element.querySelectorAll<HTMLElement>("[data-channel-row]")) {
				const height = row.getBoundingClientRect().height;
				const message = messages[Number(row.dataset.channelRow)];
				if (message && height > 0 && heights.current.get(message.id) !== height) {
					heights.current.set(message.id, height);
					changed = true;
				}
			}
			if (changed) setMeasurement({ source: heights.current, heights: new Map(heights.current) });
		};
		measure();
		if (typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver(measure);
		observer.observe(element);
		for (const row of element.querySelectorAll<HTMLElement>("[data-channel-row]")) observer.observe(row);
		return () => observer.disconnect();
	}, [messages, start, end, identity]);

	return (
		<div ref={list}>
			<div aria-hidden="true" style={{ height: offsets[start] }} />
			{messages.slice(start, end).map((message, index) => (
				<div
					key={message.id}
					data-channel-row={start + index}
					data-channel-message-id={message.id}
					className="flow-root"
				>
					{message.authorKind === "human" ? (
						<article className="mb-6 flex justify-end">
							<div className="max-w-[80%]">
								<div className="mb-1 flex flex-wrap justify-end gap-x-2 text-ui-11 text-ink-faint">
									<span>{t("channels.you")}</span>
									<time dateTime={message.at}>{new Date(message.at).toLocaleString()}</time>
								</div>
								<p className="select-text whitespace-pre-wrap break-words rounded-2xl rounded-br-md bg-user-bubble px-4 py-2.5 text-ui-15 leading-[1.7] text-ink shadow-soft">
									{message.body}
								</p>
							</div>
						</article>
					) : (
						<article className="mb-6 flex items-start gap-3">
							<ChannelAvatar environment={environmentKey(target.environment)} sender={message.sender} />
							<div className="min-w-0 flex-1">
								<div className="mb-1 flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
									<span className="text-ui-13 font-medium text-ink-2">
										{message.name && message.name !== message.sender ? message.name : t("projects.untitled")}
									</span>
									{message.handle && <span className="text-ui-11 text-ink-faint">{message.handle}</span>}
									<time dateTime={message.at} className="text-ui-11 text-ink-faint">
										{new Date(message.at).toLocaleString()}
									</time>
								</div>
								<Markdown text={message.body} isolated />
							</div>
						</article>
					)}
				</div>
			))}
			<div aria-hidden="true" style={{ height: total - (offsets[end] ?? total) }} />
		</div>
	);
}
