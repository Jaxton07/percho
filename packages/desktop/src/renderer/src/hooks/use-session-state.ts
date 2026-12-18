import type { AvailableModel } from "@percho/shared";
import { useMemo } from "react";
import { clampThinkingLevel, THINKING_LEVELS, type ThinkingLevel } from "../lib/thinking";
import { selectTargetModel, selectTargetThinkingLevel, useSessionsStore } from "../stores/sessions";
import { useTranscriptStore } from "../stores/transcript";

/**
 * 按当前会话或草稿所属环境解析模型能力（图片、模型选择器、思考档位共用）。
 */
export function useActiveModelInfo(): AvailableModel | undefined {
	return useSessionsStore(selectTargetModel);
}

/** 活跃会话是否只读（subagent 产物检视）；无会话 = false */
export function useSessionReadOnly(): boolean {
	return useSessionsStore(
		(s) => s.sessions.find((x) => x.sessionId === s.activeSessionId)?.readOnly === true,
	);
}

/** 会话忙碌（agent 运行中或压缩中）：fork/撤回/发送类操作的禁用依据 */
export function useSessionBusy(sessionId: string | null): boolean {
	return useTranscriptStore((s) => {
		if (!sessionId) return false;
		const entry = s.bySession[sessionId];
		return entry?.agentActive === true || entry?.compacting === true;
	});
}

/**
 * 思考档位收拢点（模型弹层底部横条 + chip 上的档位后缀共用）：
 * - effective：draft 页读 draft 配置，真实会话 = 会话覆写 ?? 全局默认；
 * - supported：当前模型支持的档位（按 THINKING_LEVELS 顺序规范化；缺省 = 全量）；
 * - display：收敛到 supported 后的显示值（clamp 只作用于显示，不回写 store）。
 */
export function useThinkingLevelState(): {
	effective: string;
	supported: ThinkingLevel[];
	display: string;
} {
	const effective = useSessionsStore(selectTargetThinkingLevel);
	// 直接取 store 里那个数组引用（稳定），过滤放到 useMemo：selector 返回新数组会触发死循环
	const declared = useActiveModelInfo()?.thinkingLevels;
	const supported = useMemo<ThinkingLevel[]>(() => {
		if (!declared || declared.length === 0) return [...THINKING_LEVELS];
		return THINKING_LEVELS.filter((level) => declared.includes(level));
	}, [declared]);
	return { effective, supported, display: clampThinkingLevel(effective, supported) };
}
