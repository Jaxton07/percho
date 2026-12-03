import type { SessionMeta } from "@percho/shared";
import { isDailyCwd } from "../../lib/daily";
import { pathLastSegment } from "../../lib/path-display";
import { useTranscriptStore } from "../../stores/transcript";

/** 会话状态（优先级递减）：等待审批/应答 > 工作中 > 完成未读 > 空闲。顶栏胶囊与左侧轨道共用 */
export type SessionStatus = "attention" | "working" | "done" | "idle";

/** 订阅单个会话的运行状态（selector 返回字符串原始值，引用稳定不触发多余渲染） */
export function useSessionStatus(sessionId: string): SessionStatus {
	return useTranscriptStore((s): SessionStatus => {
		const entry = s.bySession[sessionId];
		if (!entry) return "idle";
		// 有待应答交互（权限或扩展对话框，D6 权限优先）即 amber 呼吸点（extension-dialogs 画板⑧）
		if (entry.pendingPermissions.length > 0 || entry.pendingDialogs.length > 0) return "attention";
		if (entry.agentActive) return "working";
		if (entry.unseenCompletion) return "done";
		return "idle";
	});
}

/** 会话显示标题：用户设置/自动生成名 → 项目目录末级（日常空间 → 本地化「日常」）→ 未命名占位 */
export function sessionTitle(session: SessionMeta, untitledLabel: string, dailyLabel?: string): string {
	return (
		session.name ??
		(isDailyCwd(session.cwd) ? dailyLabel : undefined) ??
		pathLastSegment(session.cwd) ??
		untitledLabel
	);
}

/** 项目目录末级名（空串 = 无，如 cwd 为根路径） */
export function sessionProjectDir(session: SessionMeta): string {
	return pathLastSegment(session.cwd) ?? "";
}

/** 头像字母 = 项目名（cwd 最后一段）首字母，与会话标题无关 */
export function sessionLetter(session: SessionMeta): string {
	return sessionProjectDir(session)[0] ?? "P";
}

/**
 * 项目色档位（1–8）：同一目录名同一色，色值在 globals.css 的 --project-tone-*（深浅各一套）。
 * 只按末级目录名 hash：同一项目的多个会话/工作区保持同色。
 */
export function projectToneIndex(session: SessionMeta): number {
	const name = sessionProjectDir(session);
	if (!name) return 1;
	let hash = 0;
	for (let i = 0; i < name.length; i++) hash = (hash * 31 + name.charCodeAt(i)) >>> 0;
	return (hash % 8) + 1;
}

/**
 * 头像文字色（顶栏胶囊 / 左侧轨道共用）：只读子代理 accent > 审批琥珀 > 当前墨色 >
 * 日常灰 > 其余项目色（非当前略淡）。工作中不在这里：SessionAvatar 直接换成 thinking-orbs 粒子。
 * 头像字形不在这里（JSX 在 SessionAvatar.tsx / SessionRail.tsx）。
 */
export function sessionAvatarTone(
	session: SessionMeta,
	status: SessionStatus,
	isActive: boolean,
): { className: string; style?: { color: string } } {
	if (session.readOnly) return { className: "text-accent" };
	if (status === "attention") return { className: "text-amber-500" };
	if (isActive) return { className: "text-ink" };
	if (isDailyCwd(session.cwd)) return { className: "text-ink-dim" };
	return { className: "opacity-80", style: { color: `var(--project-tone-${projectToneIndex(session)})` } };
}
