import { useLayoutEffect, useRef, useState } from "react";
import { type ActivityStatus, STATUS, translateActivityStatus } from "./activity-status";
import type { ChatTranslate } from "./messages";

const REVEAL_SPEED = 277;
const SWEEP_SPEED = 108;
const MIN_SWEEP_DURATION = 1067;

export const ENVELOPE = Array.from({ length: 33 }, (_, i) => ({
	offset: i / 32,
	alpha: Math.sin((Math.PI * i) / 32) ** 2,
}));
export const BAND = 160;

const SHINE = ENVELOPE.map(
	({ offset, alpha }) =>
		`color-mix(in srgb, var(--activity-status-shine, var(--color-ink)) ${(alpha * 100).toFixed(3)}%, transparent) ${offset * 100}%`,
).join(",");

interface PlaybackOptions {
	status: ActivityStatus;
	translate: ChatTranslate;
	language?: string;
	thinkingId?: string;
	hasRunningTool?: boolean;
	scope?: string;
	/** Optional decoration that shares the text's animation timeline. */
	onFieldWidth?: (width: number) => void;
}

/** Show one label at a time, sampling only the latest candidate at the end of each sweep. */
export function useActivityStatusPlayback({
	status,
	translate,
	language,
	thinkingId,
	hasRunningTool = false,
	scope,
	onFieldWidth,
}: PlaybackOptions) {
	const [current, setCurrent] = useState(status);
	const [revision, setRevision] = useState(0);
	const [reduced, setReduced] = useState(
		() =>
			typeof window.matchMedia === "function" &&
			window.matchMedia("(prefers-reduced-motion: reduce)").matches,
	);
	const [staticFallback, setStaticFallback] = useState(false);
	const root = useRef<HTMLSpanElement>(null);
	const words = useRef<HTMLSpanElement>(null);
	const label = useRef<HTMLSpanElement>(null);
	const svg = useRef<SVGSVGElement>(null);
	const lens = useRef<SVGRectElement>(null);
	const highlight = useRef<SVGUseElement>(null);
	const currentRef = useRef(current);
	const latest = useRef(status);
	const inputs = useRef({ thinkingId, hasRunningTool });
	const thinkingVersion = useRef(0);
	const translator = useRef(translate);
	const previousScope = useRef(scope);
	const enterNext = useRef(true);
	const generation = useRef(0);
	translator.current = translate;
	currentRef.current = current;

	useLayoutEffect(() => {
		if (inputs.current.thinkingId !== thinkingId || inputs.current.hasRunningTool !== hasRunningTool)
			thinkingVersion.current++;
		inputs.current = { thinkingId, hasRunningTool };
		latest.current = status;
		// Static presentation has no pass boundary to promote independent thinking.
		const next = (reduced || staticFallback) && thinkingId && !hasRunningTool ? STATUS.thinking : status;
		if (previousScope.current !== scope) {
			previousScope.current = scope;
			enterNext.current = true;
			currentRef.current = next;
			setCurrent(next);
			setRevision((n) => n + 1);
		} else if (reduced || staticFallback) {
			currentRef.current = next;
			setCurrent(next);
		}
	}, [status, thinkingId, hasRunningTool, scope, reduced, staticFallback]);

	useLayoutEffect(() => {
		if (typeof window.matchMedia !== "function") return;
		const media = window.matchMedia("(prefers-reduced-motion: reduce)");
		const update = () => setReduced(media.matches);
		update();
		media.addEventListener("change", update);
		return () => media.removeEventListener("change", update);
	}, []);

	// Playback is deliberately rebuilt when the shown item, language or measured geometry changes.
	// biome-ignore lint/correctness/useExhaustiveDependencies: those values invalidate the route, not its callbacks.
	useLayoutEffect(() => {
		const container = root.current;
		const text = words.current;
		const textLabel = label.current;
		const field = svg.current;
		const mask = lens.current;
		const glow = highlight.current;
		if (!container || !text || !textLabel) return;
		const epoch = ++generation.current;
		let animations: Animation[] = [];
		let particleAnimations: Animation[] = [];
		let controller: Animation | undefined;
		let alive = true;
		let lastSize = "";
		let resizeFrame = 0;
		const details: HTMLDetailsElement[] = [];
		for (let parent = container.parentElement; parent; parent = parent.parentElement) {
			if (parent instanceof HTMLDetailsElement) details.push(parent);
		}
		const expanded = () => details.some((detail) => detail.open);
		const paused = () => document.hidden;
		const syncPause = () => {
			if (field) {
				if (paused()) field.setAttribute("data-paused", "");
				else field.removeAttribute("data-paused");
				field.style.visibility = expanded() ? "hidden" : "";
			}
			if (!controller || controller.playState === "finished") return;
			if (paused())
				animations.forEach((a) => {
					a.pause();
				});
			else {
				const time = Number(controller.currentTime ?? 0);
				const start = Number(document.timeline.currentTime ?? 0) - time;
				for (const animation of animations) {
					if (expanded() && particleAnimations.includes(animation)) {
						animation.pause();
						animation.currentTime = time;
					} else {
						animation.play();
						// Assign after play: pending resume tasks must not choose different frames.
						animation.startTime = start;
					}
				}
			}
		};
		const observer =
			!field || typeof MutationObserver === "undefined" ? undefined : new MutationObserver(syncPause);
		details.forEach((detail) => {
			observer?.observe(detail, { attributes: true, attributeFilter: ["open"] });
		});
		document.addEventListener("visibilitychange", syncPause);
		const measure = () => {
			const textRect = text.getBoundingClientRect();
			const fieldRect = field?.getBoundingClientRect();
			const size = fieldRect
				? `${textRect.width},${fieldRect.width},${fieldRect.left - textRect.right}`
				: String(textRect.width);
			if (fieldRect) onFieldWidth?.(fieldRect.width);
			if (lastSize && size !== lastSize) {
				enterNext.current = false;
				setRevision((n) => n + 1);
			}
			lastSize = size;
		};
		measure();
		const resize =
			typeof ResizeObserver === "undefined"
				? undefined
				: new ResizeObserver(() => {
						cancelAnimationFrame(resizeFrame);
						resizeFrame = requestAnimationFrame(measure);
					});
		resize?.observe(text);
		if (field) resize?.observe(field);
		const clearSweep = () => {
			textLabel.classList.remove("activity-status-sweep");
			textLabel.style.backgroundImage = "";
			textLabel.style.backgroundSize = "";
			textLabel.style.backgroundRepeat = "";
			if (mask) mask.style.transform = `translateX(-${BAND}px)`;
		};
		const stop = () => {
			animations.forEach((a) => {
				a.cancel();
			});
			animations = [];
			particleAnimations = [];
			controller = undefined;
			clearSweep();
		};
		const supported =
			typeof text.animate === "function" &&
			typeof textLabel.animate === "function" &&
			(!field || (typeof mask?.animate === "function" && typeof glow?.animate === "function"));
		if (!supported && !staticFallback) setStaticFallback(true);
		const wait = async (animation: Animation) => {
			try {
				await animation.finished;
				return alive && generation.current === epoch;
			} catch (error) {
				if (error instanceof DOMException && error.name === "AbortError") return false;
				throw error;
			}
		};
		const run = async () => {
			if (enterNext.current) {
				enterNext.current = false;
				container.dataset.phase = "enter";
				controller = text.animate([{ clipPath: "inset(0 100% 0 0)" }, { clipPath: "inset(0 0% 0 0)" }], {
					duration: Math.max(1, Math.round((text.getBoundingClientRect().width / REVEAL_SPEED) * 1000)),
					easing: "linear",
				});
				animations = [controller];
				syncPause();
				if (!(await wait(controller))) return;
				stop();
			}
			while (alive && generation.current === epoch) {
				const startThinking = !inputs.current.hasRunningTool ? inputs.current.thinkingId : undefined;
				const startThinkingVersion = thinkingVersion.current;
				const tr = text.getBoundingClientRect();
				const pr = field?.getBoundingClientRect();
				const gap = pr ? Math.max(0, pr.left - tr.right) : 0;
				const width = tr.width + gap + (pr?.width ?? 0);
				const duration = Math.max(
					pr ? MIN_SWEEP_DURATION : 1,
					Math.round(((width + BAND) / SWEEP_SPEED) * 1000),
				);
				textLabel.style.backgroundImage = `linear-gradient(90deg, ${SHINE}), linear-gradient(currentColor, currentColor)`;
				textLabel.style.backgroundSize = `${BAND}px 100%, 100% 100%`;
				textLabel.style.backgroundRepeat = "no-repeat";
				textLabel.classList.add("activity-status-sweep");
				controller = textLabel.animate(
					[{ backgroundPosition: `-${BAND}px 0, 0 0` }, { backgroundPosition: `${width}px 0, 0 0` }],
					{ duration, easing: "linear" },
				);
				if (pr && mask && glow) {
					const sweep = mask.animate(
						[
							{ transform: `translateX(${-BAND - tr.width - gap}px)` },
							{ transform: `translateX(${pr.width}px)` },
						],
						{ duration, easing: "linear" },
					);
					const breathe = glow.animate(
						[{ transform: "scaleY(.88)" }, { transform: "scaleY(1.04)" }, { transform: "scaleY(.88)" }],
						{ duration, easing: "ease-in-out" },
					);
					// Cancellation rejects every track, not only the controller.
					void wait(sweep);
					void wait(breathe);
					particleAnimations = [sweep, breathe];
				}
				animations = [controller, ...particleAnimations];
				const start = document.timeline.currentTime;
				animations.forEach((a) => {
					a.startTime = start;
				});
				container.dataset.phase = "pass";
				syncPause();
				if (!(await wait(controller))) return;
				stop();
				const input = inputs.current;
				const candidate =
					startThinking &&
					startThinking === input.thinkingId &&
					!input.hasRunningTool &&
					startThinkingVersion === thinkingVersion.current
						? STATUS.thinking
						: latest.current;
				if (
					translateActivityStatus(candidate, translator.current) !==
					translateActivityStatus(currentRef.current, translator.current)
				) {
					enterNext.current = true;
					currentRef.current = candidate;
					setCurrent(candidate);
					return;
				}
			}
		};
		if (supported && !reduced && !staticFallback) void run();
		else {
			container.dataset.phase = "static";
			syncPause();
		}
		return () => {
			alive = false;
			generation.current++;
			stop();
			if (field) field.style.visibility = "";
			observer?.disconnect();
			resize?.disconnect();
			cancelAnimationFrame(resizeFrame);
			document.removeEventListener("visibilitychange", syncPause);
		};
	}, [current, language, revision, reduced, staticFallback, onFieldWidth]);

	return { current, reduced, isStatic: reduced || staticFallback, root, words, label, svg, lens, highlight };
}
