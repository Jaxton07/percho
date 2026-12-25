import { isActiveSubagent, type SubagentRunUi } from "@percho/shared";
import { useLayoutEffect, useRef } from "react";
import { createSubagentMotion, RESTING_EYES } from "./motion";

/** Stagger each worker's eye motion without assigning an identity color. */
function motionOffset(identity: string): number {
	const ordinal = /^A(\d+)$/.exec(identity);
	if (ordinal) return (Number(ordinal[1]) - 1) % 6;
	let hash = 0;
	for (const char of identity) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
	return hash % 6;
}

export function SubagentAvatar({
	identity,
	status,
	size = 18,
	label,
}: {
	identity: string;
	status: SubagentRunUi["status"];
	size?: number;
	label?: string;
}) {
	const svg = useRef<SVGSVGElement>(null);
	const left = useRef<SVGPathElement>(null);
	const right = useRef<SVGPathElement>(null);
	const active = isActiveSubagent(status === "error" ? "failed" : status);

	useLayoutEffect(() => {
		const node = svg.current;
		if (!node) return;
		const write = ([a, b]: readonly [string, string]) => {
			left.current?.setAttribute("d", a);
			right.current?.setAttribute("d", b);
		};
		write(RESTING_EYES);
		if (!active) return;
		const media = window.matchMedia("(prefers-reduced-motion: reduce)");
		const advance = createSubagentMotion();
		advance((motionOffset(identity) + Math.random()) / 4);
		let visible = false;
		let frame: number | undefined;
		let last: number | undefined;
		const tick = (now: number) => {
			if (last === undefined) last = now;
			if (now - last >= 1000 / 30) {
				write(advance((now - last) / 1000));
				last = now;
			}
			frame = requestAnimationFrame(tick);
		};
		const sync = () => {
			if (frame !== undefined) cancelAnimationFrame(frame);
			frame = undefined;
			last = undefined;
			if (media.matches) write(RESTING_EYES);
			if (visible && !document.hidden && !media.matches) frame = requestAnimationFrame(tick);
		};
		const observer = new IntersectionObserver((entries) => {
			for (const entry of entries) visible = entry.isIntersecting;
			sync();
		});
		observer.observe(node);
		media.addEventListener("change", sync);
		document.addEventListener("visibilitychange", sync);
		return () => {
			if (frame !== undefined) cancelAnimationFrame(frame);
			observer.disconnect();
			media.removeEventListener("change", sync);
			document.removeEventListener("visibilitychange", sync);
		};
	}, [active, identity]);

	return (
		<svg
			ref={svg}
			viewBox="-1 -1 2 2"
			width={size}
			height={size}
			className="shrink-0"
			data-subagent-avatar=""
			data-state={status}
			role={label ? "img" : undefined}
			aria-label={label}
			aria-hidden={label ? undefined : true}
		>
			<circle r={1} fill="var(--color-subagent-avatar)" />
			<g fill="var(--color-subagent-eyes)">
				<path ref={left} d={RESTING_EYES[0]} />
				<path ref={right} d={RESTING_EYES[1]} />
			</g>
		</svg>
	);
}
