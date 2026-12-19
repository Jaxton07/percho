import { type DesktopPetProps, useLanguage } from "@percho/plugin-api";

export function Pet({ working, dragging, clickCount, velocityX }: DesktopPetProps) {
	const language = useLanguage();
	const lean = dragging ? Math.max(-10, Math.min(10, velocityX)) : 0;
	return (
		<div style={{ width: "100%", height: "100%", transform: `skewX(${lean}deg)` }}>
			<style>{`
				@keyframes mini-diamond-pop {
					40% { transform: translateY(-10px) scale(1.08); }
				}
				.mini-diamond-pop { animation: mini-diamond-pop 400ms ease-out; }
				@media (prefers-reduced-motion: reduce) {
					.mini-diamond-pop { animation: none; }
				}
			`}</style>
			<svg
				key={clickCount}
				className={clickCount > 0 ? "mini-diamond-pop" : undefined}
				viewBox="0 0 72 72"
				width="100%"
				height="100%"
				role="img"
				aria-label={language === "zh" ? "小菱桌宠" : "Little Diamond desktop pet"}
			>
				<path d="M36 0 72 36 36 72 0 36Z" fill={working ? "#58ad9c" : "#8671d9"} />
				<circle cx="27" cy="32" r="3" fill="white" />
				<circle cx="45" cy="32" r="3" fill="white" />
				<path d="M29 43q7 8 14 0" fill="none" stroke="white" strokeWidth="2.5" strokeLinecap="round" />
			</svg>
		</div>
	);
}
