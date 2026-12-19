import { type DesktopPetProps, useLanguage } from "@percho/plugin-api";
import { memo, useEffect, useRef, useState } from "react";
import blinkUrl from "./assets/blink.png";
import happyUrl from "./assets/happy.png";
import idleUrl from "./assets/idle.png";
import squashUrl from "./assets/squash.png";
import workingUrl from "./assets/working.png";

const frames = { idle: idleUrl, blink: blinkUrl, working: workingUrl, squash: squashUrl, happy: happyUrl };

type Frame = keyof typeof frames;

// 同姿势叠在 idle 底帧上，避免两帧交叉淡化时的白闪；举手的 happy 是例外。
function frameOpacity(frame: Frame, active: Frame): number {
	if (frame === "idle") return Number(active !== "happy");
	return Number(frame === active);
}

const petCss = `
.percho-ds-whale-maid-bubbles { --bubble-outline: rgba(125, 175, 255, 0.95); --bubble-fill: rgba(190, 220, 255, 0.35); }
@keyframes percho-ds-whale-maid-float { 0%, 100% { transform: translateY(0); } 50% { transform: translateY(-8px); } }
.percho-ds-whale-maid-float, .percho-ds-whale-maid-bounce, .percho-ds-whale-maid-stage { width: 100%; height: 100%; }
.percho-ds-whale-maid-float { animation: percho-ds-whale-maid-float 3.8s ease-in-out infinite; }

@keyframes percho-ds-whale-maid-bounce {
	0%, 100% { transform: scale(1); }
	35% { transform: scale(1.1); }
	60% { transform: scale(0.96); }
}
.percho-ds-whale-maid-bounce[data-happy] {
	animation: percho-ds-whale-maid-bounce 0.62s cubic-bezier(0.34, 1.56, 0.64, 1);
	transform-origin: 50% 100%;
}

.percho-ds-whale-maid-stage { position: relative; transform-origin: 50% 100%; }
.percho-ds-whale-maid-stage:not([data-dragging]) { transition: transform 420ms cubic-bezier(0.34, 1.56, 0.64, 1); }
.percho-ds-whale-maid-frame {
	position: absolute; inset: 0; width: 100%; height: 100%; object-fit: contain;
	transition: opacity 160ms ease;
}

.percho-ds-whale-maid-bubbles { position: absolute; left: 56%; top: 0; }
.percho-ds-whale-maid-bubbles i {
	box-sizing: border-box; position: absolute; width: 9px; height: 9px; border-radius: 50%;
	border: 1.5px solid var(--bubble-outline); background: var(--bubble-fill);
	opacity: 0; animation: percho-ds-whale-maid-bubble 1.8s ease-in infinite;
}
.percho-ds-whale-maid-bubbles i:nth-child(2) { left: 14px; width: 6px; height: 6px; animation-delay: 0.6s; }
.percho-ds-whale-maid-bubbles i:nth-child(3) { left: -12px; width: 7px; height: 7px; animation-delay: 1.1s; }
@keyframes percho-ds-whale-maid-bubble {
	0% { transform: translateY(8px) scale(0.6); opacity: 0; }
	25% { opacity: 0.95; }
	100% { transform: translateY(-36px) scale(1); opacity: 0; }
}

.percho-ds-whale-maid-heart {
	position: absolute; left: 50%; top: 16%; font-size: 22px; line-height: 1;
	animation: percho-ds-whale-maid-heart 0.9s ease-out forwards;
}
@keyframes percho-ds-whale-maid-heart {
	0% { opacity: 0; transform: translate(-50%, 8px) scale(0.5); }
	25% { opacity: 1; }
	100% { opacity: 0; transform: translate(-50%, -32px) scale(1.15); }
}

@media (prefers-reduced-motion: reduce) {
	.percho-ds-whale-maid-float, .percho-ds-whale-maid-bounce[data-happy], .percho-ds-whale-maid-heart { animation: none; }
	.percho-ds-whale-maid-bubbles { display: none; }
	.percho-ds-whale-maid-stage:not([data-dragging]), .percho-ds-whale-maid-frame { transition: none; }
}`;

export const Pet = memo(function Pet({
	working,
	dragging,
	clickCount,
	velocityX,
	reducedMotion,
}: DesktopPetProps) {
	const lang = useLanguage();
	const lastClick = useRef(clickCount);
	const [happyClick, setHappyClick] = useState(0);
	const [blinking, setBlinking] = useState(false);

	useEffect(() => {
		if (lastClick.current === clickCount) return;
		lastClick.current = clickCount;
		setHappyClick(clickCount);
		const timeout = setTimeout(() => setHappyClick(0), 900);
		return () => clearTimeout(timeout);
	}, [clickCount]);

	const happy = happyClick > 0;
	useEffect(() => {
		setBlinking(false);
		if (working || dragging || happy || reducedMotion) return;
		let open: ReturnType<typeof setTimeout>;
		let closed: ReturnType<typeof setTimeout>;
		const blink = () => {
			open = setTimeout(
				() => {
					setBlinking(true);
					closed = setTimeout(() => {
						setBlinking(false);
						blink();
					}, 150);
				},
				2400 + Math.random() * 2800,
			);
		};
		blink();
		return () => {
			clearTimeout(open);
			clearTimeout(closed);
		};
	}, [working, dragging, happy, reducedMotion]);

	const active: Frame = dragging
		? "squash"
		: happy
			? "happy"
			: working
				? "working"
				: blinking
					? "blink"
					: "idle";
	const stretch = dragging && !reducedMotion ? Math.min(Math.abs(velocityX) * 0.004, 0.07) : 0;
	return (
		<div
			className="percho-ds-whale-maid-float"
			role="img"
			aria-label={lang === "zh" ? "鲸鱼娘桌宠" : "Whale maid pet"}
		>
			<style>{petCss}</style>
			{/* 浮动、弹跳和果冻拉伸各用自己的 transform 层。 */}
			<div key={happyClick} className="percho-ds-whale-maid-bounce" data-happy={happy || undefined}>
				<div
					className="percho-ds-whale-maid-stage"
					data-dragging={dragging || undefined}
					style={{ transform: `scale(${1 + stretch}, ${1 - stretch * 0.7})` }}
				>
					{(Object.keys(frames) as Frame[]).map((frame) => (
						<img
							key={frame}
							src={frames[frame]}
							alt=""
							draggable={false}
							className="percho-ds-whale-maid-frame"
							style={{ opacity: frameOpacity(frame, active) }}
						/>
					))}
					{working && !dragging && (
						<span className="percho-ds-whale-maid-bubbles" aria-hidden="true">
							<i />
							<i />
							<i />
						</span>
					)}
					{happy && (
						<span className="percho-ds-whale-maid-heart" aria-hidden="true">
							💙
						</span>
					)}
				</div>
			</div>
		</div>
	);
});
