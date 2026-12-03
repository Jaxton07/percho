import type { SessionMeta } from "@percho/shared";
import { ThinkingOrb } from "thinking-orbs";
import { isDailyCwd } from "../../lib/daily";
import { CoffeeIcon, SubagentIcon } from "../icons";
import { type SessionStatus, sessionAvatarTone, sessionLetter } from "./session-status";

/**
 * 会话头像（顶栏胶囊 / 左侧轨道 / 悬浮会话列表三处共用一份渲染）：
 * 字形 = 空间归属（只读子代理图标 / 日常咖啡 / 项目目录首字母），
 * 底色 = 运行状态（审批琥珀 / 完成未读绿点 / 当前会话墨色），色板在 session-status.ts。
 * 工作中不再用墨色方块：直接换成 thinking-orbs 的 shaping 粒子（与聊天区状态行同一套几何），
 * 16/18px 槽按 20px 预设绘制后缩放；作业详见 .local/design/ux/session-pill-avatar。
 * 只订阅调用方已算好的 status，本组件不自己订状态（顶栏 ghost 与轨道展开胶囊都要复用）。
 */
export function SessionAvatar({
	session,
	status,
	isActive,
	size = 16,
	/** 完成绿点的描边色：跟随所在浮层的底色（画布上的胶囊用 canvas，面板 veil 上用 surface） */
	dotRing = "ring-surface",
}: {
	session: SessionMeta;
	status: SessionStatus;
	isActive: boolean;
	/** 尺寸：16 = 顶栏胶囊/轨道，18 = 悬浮列表 */
	size?: 16 | 18;
	dotRing?: "ring-canvas" | "ring-surface";
}) {
	const daily = isDailyCwd(session.cwd);
	const box = size === 18 ? "h-[18px]" : "h-4";
	// 工作中：粒子替代字母（不显示项目字形/底色，状态本身占据整个头像槽）
	if (!session.readOnly && status === "working") {
		return (
			<span className={`relative flex shrink-0 items-center justify-center ${box}`}>
				<ThinkingOrb state="shaping" size={20} style={{ width: size, height: size }} aria-hidden="true" />
			</span>
		);
	}
	// 无框字母：只留字形与颜色，方块底色不再承载状态
	const tone = sessionAvatarTone(session, status, isActive);
	return (
		<span
			className={`relative flex shrink-0 items-center justify-center font-semibold text-ui-11 leading-none ${box} ${tone.className}`}
			style={tone.style}
		>
			{session.readOnly ? (
				<SubagentIcon size={11} />
			) : daily ? (
				<CoffeeIcon size={10} />
			) : (
				sessionLetter(session).toUpperCase()
			)}
			{!session.readOnly && status === "done" && (
				<span
					className={`absolute -right-0.5 -top-0.5 h-1.5 w-1.5 rounded-full bg-green-500 ring-1 ${dotRing}`}
				/>
			)}
		</span>
	);
}
