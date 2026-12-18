/**
 * 压缩适配：百分比提前触发与收尾观测；摘要内容由 SDK 默认流程处理。
 *
 * 模块分层（plan §新增模块）：
 * - types / estimate / guard / bound：**纯函数核心**，零 SDK / 零仓库 import —— 单测不用 mock SDK，
 *   离线重放脚本（scripts/replay-compaction-bound.mts）import 同一份实现做同构验证（单一事实源）
 * - config：`settings.json` 的 `compactionGuard` 段（内部调参面，不进设置页）
 * - request-policy：SDK 可选提前触发策略；extension：仅收尾观测
 * - 摘要有界化等旧纯函数只供离线回放，不接入产品摘要请求
 *
 * 生命周期约束见 docs/sdk.md，具体边界由真实 SDK 回归覆盖。
 */

export { type BoundOptions, boundMessages, capActive } from "./bound";
export { readCompactionGuardConfig } from "./config";
export { estimateTokens } from "./estimate";
export {
	type CompactionGuardExtensionOptions,
	makeCompactionGuardExtension,
	sdkSerializer,
} from "./extension";
export {
	applyOutcome,
	backoffMultiplier,
	type ContextUsageLike,
	cooldownMsFor,
	createGuardState,
	decideTrigger,
	type GuardState,
	judgeOutcome,
	MAX_INEFFECTIVE_STREAK,
	MIN_EFFECTIVE_DROP_RATIO,
	percentOf,
	recordTrigger,
	type TriggerDecision,
	type TriggerInput,
	type TriggerSkipReason,
} from "./guard";
export { type CompactionReasonEvent, GuardTriggerMarkers } from "./trigger-marker";
export {
	type CompactionBoundResult,
	type CompactionBoundStats,
	type CompactionGuardConfig,
	type CompactionGuardObservation,
	type CompactionGuardOutcome,
	type CompactionGuardPhase,
	type CompactionGuardReason,
	DEFAULT_COMPACTION_GUARD_CONFIG,
	type GuardMessage,
} from "./types";
