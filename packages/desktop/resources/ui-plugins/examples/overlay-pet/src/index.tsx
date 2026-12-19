import { usePluginState, useSessionsStore, useTranscriptStore } from "@percho/plugin-api";
import { memo } from "react";

/**
 * 悬浮桌宠（随包示例）：
 * - contribution 无 props，数据经 host API stores 自取（store 连接型）
 * - 常驻动画只走 CSS transform（合成器线程），prefers-reduced-motion 退化
 * - 容器 pointer-events-none，交互子树自己开 pointer-events-auto（这里开在宠物本体上）
 */
const petCss = `
@keyframes pet-breathe {
	0%, 100% { transform: scale(1); }
	50% { transform: scale(1.14); }
}
.pet-breathe { animation: pet-breathe 2.4s ease-in-out infinite; }
@media (prefers-reduced-motion: reduce) {
	.pet-breathe { animation: none; }
}`;

export const Pet = memo(function Pet() {
	const activeSessionId = useSessionsStore((s) => s.activeSessionId);
	// agentActive 是 per-session 状态；无活跃会话按空闲处理
	const agentActive = useTranscriptStore((s) =>
		activeSessionId ? (s.bySession[activeSessionId]?.agentActive ?? false) : false,
	);
	// The editor and this contribution share the keys declared in plugin.json.
	const [size] = usePluginState<unknown>("size", 48);
	const [breathe] = usePluginState<unknown>("breathe", true);
	const [look] = usePluginState<unknown>("look", "paw");
	const diameter = typeof size === "number" && size >= 32 && size <= 80 && size % 4 === 0 ? size : 48;
	return (
		<>
			<style>{petCss}</style>
			<div className="pointer-events-auto flex flex-col items-center gap-1.5">
				<div
					style={{ width: diameter, height: diameter, fontSize: diameter * 0.42 }}
					className={`flex items-center justify-center rounded-full border border-border bg-surface shadow-soft ${
						agentActive && breathe !== false ? "pet-breathe" : ""
					}`}
				>
					{look === "star" ? "⭐" : "🐾"}
				</div>
				<span className="rounded-full bg-surface px-2 py-0.5 text-[10px] text-ink-dim shadow-soft">
					{agentActive ? "working…" : "idle"}
				</span>
			</div>
		</>
	);
});
