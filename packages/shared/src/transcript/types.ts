import type { AskUserReceipt } from "../ask-user";
import type { ChannelWakePause } from "../channel-wakeup";
import type { ChartResult } from "../chart";
import type { ComposerDocument, ReadAudioInfo } from "../composer-document";
import type { DisplayImage } from "../display-image";
import type { UiError } from "../errors";
import type { ModelGenerationStats } from "../model-generation";
import type { ScheduleToolStatus } from "../scheduled-tasks";
import type { LegacyCompactionPause, PendingMessage, SessionGoal } from "../session";
import type { SessionHistoryWindow } from "../session-history";
import type { SkillInvocationDisplay } from "../skill-invocation";
import type { SubagentRunSummary } from "../subagent";
import type { TodoItem } from "../todo";

/** SDK 自动重试（auto_retry_start）即时信息：状态行文案 + 出现/清除时机都来自事件流 */
export interface RetryInfo {
	attempt: number;
	maxAttempts: number;
	delayMs: number;
}

/** 会话 UI 态类型（transcript reducer 的状态形状） */

/** 子代理运行（UI 态：流式期 running，固化后 done/error） */
export interface SubagentRunUi {
	shortId?: string;
	/** 本地稳定标识（React key 用） */
	key: string;
	agent: string;
	title?: string;
	task?: string;
	status:
		| "running"
		| "done"
		| "error"
		| "queued"
		| "aborted"
		| "starting"
		| "cancelling"
		| "interrupted"
		| "waiting"
		| "retrying";
	summary?: SubagentRunSummary;
	index?: number;
	model?: string;
	/** 子代理实际生效的思考档位（运行中/完成后均可用） */
	thinkingLevel?: string;
	tokens?: number;
	exitCode?: number;
	artifactsDir?: string;
	/** 子代理会话文件路径（点击打开完整对话） */
	sessionFile?: string;
}

/** user/assistant UI 消息公共基座（两形态同构字段收敛；专用字段在分支内联） */
interface UIBaseMessage {
	id: string;
	text: string;
	timestamp: number;
	/** 会话树 entry id（仅历史回放消息有；撤回/fork 精确定位，缺省时按文本+时间戳兑底） */
	entryId?: string;
	/** 完整持久化文本（skill 展开或展示净化后保留），仅供撤回/fork 匹配；绝不能渲染、复制或进入可访问文本 */
	sourceText?: string;
}

/** 单条 UI 消息 */
export type UIMessage =
	| (UIBaseMessage & {
			kind: "user";
			goalSubmissionId?: string;
			fromParentAgent?: true;
			document?: ComposerDocument;
			images: DisplayImage[];
			/** 已展开 skill 的安全展示信息（不含正文或路径） */
			skill?: SkillInvocationDisplay;
			/**
			 * 乐观回显：发送瞬间本地插入、等权威 `message_start(user)` 到达时**原位认领**（见 reducer）。
			 * 仅 UI 态——不入历史、不入 trace、不写盘；认出后即清。
			 */
			pending?: boolean;
			/**
			 * 引导中：这条已交给引导队列、还没进入上下文。带 pending 一起存在，
			 * 气泡只在待发送列表里还有这条（`itemId`）时成立；投递或清空后由列表事件清掉。
			 */
			steering?: { itemId: string };
	  })
	| (UIBaseMessage & {
			kind: "assistant";
			markdownImages?: import("../chat-media").MarkdownImages;
			/** undefined = 真实回复统计未知；null = 同一回复拆出的展示片段。 */
			generation?: ModelGenerationStats | null;
			thinking: string;
			tools: UIToolCall[];
	  })
	| {
			/** 错误卡（live 与历史回放共用的统一报错信封；派生消息，不持久化 — text 恒为空串，渲染走 error） */
			kind: "error";
			id: string;
			text: string;
			timestamp: number;
			error: UiError;
	  }
	| {
			kind: "system";
			id: string;
			text: string;
			timestamp: number;
			compact?: CompactionUiState;
			channelWake?: { topics: string[] };
			goalCompleted?: string;
			/** subagent 互斥接管通知（结构化字段，渲染层 i18n；dedup 以 extensionPath 为准） */
			mutex?: { extensionPath: string; tools: string[] };
	  }
	| {
			/** show_image 工具发给用户看的图片（assistant 侧独立消息，tool_execution_end 时立即落 messages） */
			kind: "image";
			id: string;
			entryId?: string;
			ownerSessionId?: string;
			toolCallId?: string;
			images: DisplayImage[];
			paths: string[];
			timestamp: number;
	  }
	| {
			/** subagent 工具调用（独立行，不收进工具折叠区；流式期 running，固化后 done/error） */
			kind: "subagent";
			id: string;
			runs: SubagentRunUi[];
			timestamp: number;
	  };

/** 压缩触发原因（实时事件携带） */
export type CompactionReason = "manual" | "threshold" | "overflow";

/** 上下文压缩系统消息状态（实时：compaction_start → compaction_end 更新同一条；重开会话：从会话树 compaction entry 回放） */
export interface CompactionUiState {
	status: "running" | "done" | "cancelled" | "error";
	/** 实时事件必带；**历史回放没有**（磁盘 compaction entry 不存原因）—— 缺省时分割线不显示原因 */
	reason?: CompactionReason;
	summary?: string;
	tokensBefore?: number;
	/** 压缩后 token 估值：实时事件给；历史回放没有（不落盘）→ 只能显示「压缩前 x」 */
	tokensAfter?: number;
	errorMessage?: string;
}

/** 工具调用卡片状态 */
export interface UIToolCall {
	scheduleStatus?: ScheduleToolStatus;
	/** Derived display cards belong to their root and never select the outer activity. */
	activityRootId?: string;
	chart?: ChartResult;
	memoryTaskId?: string;
	readAudio?: ReadAudioInfo;
	/** ask_user 成功结束时的问答回执（聊天记录在工具组下方显示） */
	askUser?: AskUserReceipt;
	/** 本地稳定标识（React key 用）：创建时分配，不随 toolcall_end 改写（id 会从 "" 翻转为真实 id） */
	key: string;
	id: string;
	name: string;
	/** 参数摘要（JSON 或纯文本） */
	args: string;
	/** 执行输出累积 */
	output: string;
	/** unified patch（仅 edit 工具成功时由 SDK details.patch 写入；write/其他工具无此字段） */
	diff?: string;
	state: "running" | "done" | "error";
	/** 首次收到 live 执行开始事件的本地时间；历史或恢复未知时缺省。 */
	startedAt?: number;
	/** 执行结束时刻（live = reducer 在 tool_execution_end 盖戳；历史 = toolResult entry timestamp 透传）；
	 * 轮次计时（deriveTurnTimings）用，子代理工具除外（独立行 timestamp 承担） */
	endedAt?: number;
	/** content 块绝对索引（toolcall_start 时记录）：与 StreamingState.textBlockIndex 比较判定「正文前/正文后」，
	 * 保住同 turn 内 text→toolCall 交错的时序；历史回放消息由 backend 预拆分，不带此字段 */
	blockIndex?: number;
}

/** 预览活动条目：事件流按首次到达顺序追加，只服务 live preview，不写入历史。 */
export type ActivityEntry =
	/** 按 content block 拆分，避免 think → tool → think 复用固定身份。 */
	| { id: string; kind: "thinking"; text: string }
	/** 工具参数随 delta 累积，toolcall_end 用最终规范参数覆盖。 */
	| { id: string; kind: "tool"; name: string; args: string };

/** 进行中的流式累积 */
export interface StreamingState {
	/** 消息 id：容器创建时预生成，turn_end 固化时复用同一个 id —— 流式与固化后的 MessageItem key 一致，
	 * 组件不 remount，Markdown 的平滑输出 controller 得以存活续播（否则固化瞬间平滑被打断、整段跳变） */
	id: string;
	text: string;
	thinking: string;
	tools: UIToolCall[];
	/** 当前轮已收到终态的工具调用，用于过滤事件重放。 */
	finishedToolCallIds?: string[];
	/** Live only, in start order. No script or tool results are retained. */
	nestedActivities?: Array<{
		rootId: string;
		id: string;
		name: string;
		args?: string;
		startedAt: number;
		scheduleStatus?: ScheduleToolStatus;
	}>;
	/** show_image 发图缓冲：tool_execution_end 先入缓冲，turn_end 固化时排在 assistant 消息之后（与历史回放顺序一致） */
	pendingImages: { images: DisplayImage[]; paths: string[]; toolCallId?: string; blockIndex?: number }[];
	/** 子代理运行缓冲：tool_execution_start 建占位（工作中），end 用 details 完善，turn_end 固化为独立消息 */
	subagentRuns: SubagentRunUi[];
	/** 调用的运行槽位与布局，终态后保留至轮末；活跃性由任务状态判定。 */
	subagentByToolCallId: Record<
		string,
		{ start: number; count: number; blockIndex?: number; callOrder?: number }
	>;
	/** 最近一次 toolcall_start 的工具索引 */
	activeToolIndex: number;
	/** assistant 消息 content 绝对索引 → tools 数组索引（事件带 contentIndex，须按此匹配） */
	toolByContentIndex: Record<number, number>;
	/** toolCallId → 原始 output delta 累积，仅用于每次重算 display output；绝不能交给渲染层 */
	rawToolOutputs?: Record<string, string>;
	/** 到达顺序的活动序列（thinking / tool call 穿插），预览行数据源 */
	activity: ActivityEntry[];
	/** 首个非纯空白 text 块的 contentIndex（正文起点锚）；null = 本 turn 尚无可见正文。同 turn 的工具按
	 * blockIndex 与之比较分「正文前/正文后」——否则平铺模型会把正文后的工具（如
	 * “任务完成，清空列表”+todo clear）倒挂到正文上方并进前一个折叠组，时序反转 */
	textBlockIndex: number | null;
}

export type SessionPhase = "idle" | "streaming" | "awaiting_permission";

export interface SessionTranscriptState {
	/** Live automatic report delivery state, independent of child execution status. */
	subagentReportPending?: boolean;
	/** Authoritative owned delegations; independent of the parent's SDK streaming state. */
	subagents?: import("../subagent").SubagentRunData[];
	channelWakePause?: ChannelWakePause | null;
	goal?: SessionGoal | null;
	/** 缺省为完整历史；分页元数据仅由同源baseline/历史页推进。 */
	history?: SessionHistoryWindow;
	/** 只读旧快照或回放中的压缩暂停原因；新一轮运行清空。 */
	compactionPause?: LegacyCompactionPause | null;
	summarizationRetry?: RetryInfo | null;
	messages: UIMessage[];
	streaming: StreamingState | null;
	phase: SessionPhase;
	/** agent 运行中（用户发消息后 → 下一次正文回复间为 true，agent 结束/中止为 false） */
	agentActive: boolean;
	/** 后台会话完成未读（agentActive true→false 时该会话未被查看则置 true；查看/重新开工清除）。reducer 不维护，由 store 层按 isActiveViewing 处理 */
	unseenCompletion: boolean;
	/** 运行中的待发送列表（排队 + 引导，SDK queue_update 事件整组替换；投递/清空后变短或清空） */
	pendingMessages: PendingMessage[];
	/** 上下文压缩进行中（compaction_start/end 驱动；期间禁发——SDK 拒绝压缩中的 prompt，前端提前拦截保草稿） */
	compacting: boolean;
	/** todo 工具维护的任务列表（跨 turn 存活；compaction 后由 loadTodos 从 backend 恢复） */
	todos: TodoItem[];
	/** 本轮 turn_end 已见 LLM 错误但尚未确定是否落卡（agent_end willRetry=true → 丢弃；false → 落卡
	 * —— SDK 每个 retry 轮都发 turn_end(error)，立即落卡会在重试场景产多张卡且成功后残留，
	 * 违背「只有最终失败才落卡」）。清空时机：agent_end/agent_settled/stream_guard_tripped。 */
	pendingLlmError: UiError | null;
	/** SDK 自动重试瞬时信息（auto_retry_start → 状态行；有效思考/正文增量、auto_retry_end 或 agent_settled 清） */
	retrying: RetryInfo | null;
	/** 最近一次 agent run 的固化结束时刻（agent_end willRetry=false / agent_settled 盖戳，agent_start 清）；
	 * 最后一轮计时定格用——晚于最后一条消息落地，取 max 防「运行中末帧 > 定格值」回退 */
	runEndedAt?: number;
}

export function emptyTranscript(): SessionTranscriptState {
	return {
		compactionPause: null,
		summarizationRetry: null,
		messages: [],
		streaming: null,
		phase: "idle",
		agentActive: false,
		unseenCompletion: false,
		pendingMessages: [],
		compacting: false,
		todos: [],
		pendingLlmError: null,
		retrying: null,
	};
}
