import { splitStreamingResults } from "./helpers";
import type { TurnChanges } from "./turn-files";
import type { TurnTiming } from "./turn-timings";
import type { ActivityEntry, StreamingState, SubagentRunUi, UIMessage, UIToolCall } from "./types";

/**
 * 聊天行构建（transcript → 渲染行序列）：桌面 MessageList 与 lan-web ChatView 共享的
 * 「分组大脑」。纯函数、零 React/DOM——两端各自把行模型映射成自己的渲染壳。
 *
 * 合并规则：assistant 消息的思考/工具并入折叠组，非纯空白正文是边界——正文出现时组关闭、
 * 正文作为独立行；子代理结果先落所属折叠状态行再紧跟卡片。
 */

/** 折叠组中的一条元数据项（一条消息的思考/工具，或流式中的进行中部分） */
export interface MetaItem {
	/** 所属消息身份；明细展开状态不能仅靠组内位置跨基线复用。 */
	sourceId?: string;
	thinking: string;
	tools: UIToolCall[];
	/** 流式项的活动序列（到达顺序），预览行数据源；仅流式（未提交）项携带 */
	activity?: ActivityEntry[];
	nestedActivities?: StreamingState["nestedActivities"];
}

const EMPTY_ACTIVITY: ActivityEntry[] = [];
const trailingActivityCache = new WeakMap<ActivityEntry[], { boundary: number; activity: ActivityEntry[] }>();

/** A body closes the preceding group; its activity cannot label the group after it. */
function latestGroupActivity(streaming: StreamingState, boundary: number | null): ActivityEntry[] {
	if (boundary == null) return streaming.activity;
	const cached = trailingActivityCache.get(streaming.activity);
	if (cached?.boundary === boundary) return cached.activity;
	const filtered = streaming.activity.filter((entry) => Number(entry.id.slice(1)) > boundary);
	const activity = filtered.length ? filtered : EMPTY_ACTIVITY;
	trailingActivityCache.set(streaming.activity, { boundary, activity });
	return activity;
}

export interface ActiveSubagent {
	id: string;
	/** blockIndex is local to this assistant message. */
	sourceId: string;
	blockIndex?: number;
}

export type ChatRow =
	| {
			kind: "metaGroup";
			key: string;
			items: MetaItem[];
			/** 仅当前 run 的组接收 working 信号（历史组恒为已完成） */
			working: boolean;
			/** 正文在输出或 run 已终结 → working 消失时立即结束，不做滞后缓冲 */
			endImmediately: boolean;
			subagentCount: number;
			/** 当前组仍在排队或运行的独立子代理调用。 */
			activeSubagent?: ActiveSubagent;
	  }
	| {
			kind: "message";
			key: string;
			message: UIMessage;
			/** 思考/工具已并入折叠组（渲染时不再重复展示） */
			metaInGroup: boolean;
			/** 轮次末段正文挂操作行（复制/fork） */
			showActions: boolean;
			/** 流式正文占位（固化后同 id 进入 messages，不 remount） */
			streaming: boolean;
	  }
	| { kind: "streamingSubagents"; key: string; runs: SubagentRunUi[] }
	| {
			kind: "turnDiff";
			key: string;
			/** 轮末文件变更（有变更才有；timer 行可无 diff） */
			changes?: TurnChanges;
			/** 轮次计时（桌面路径必有；lan-web 不传则行只在有 changes 时出现） */
			timing?: TurnTiming;
			/** 最后一轮且 agent 运行中（桌面包装层样式用；timer 跳动信号） */
			running: boolean;
			/** 前一行是折叠组（组自带 -mb-4，chip 不再上提） */
			afterMetaGroup: boolean;
			/** 本会话查看期间新完成的最后一轮（进场动画） */
			entering: boolean;
	  };

/**
 * agentWorking：agent 运行中、未压缩且正文未出现 → 折叠组标题 working；
 * 正文已出但工具/子代理还在跑时不熄灯（执行发生在 message_end 之后、turn_end 之前）。
 */
/** buildChatRows/isAgentWorking 的最小输入（订阅收窄：调用方只订阅这些字段，其余 transcript 字段变化不触发重算） */
export interface ChatRowsInput {
	messages: UIMessage[];
	streaming: StreamingState | null;
	agentActive: boolean;
	compacting: boolean;
	runEndedAt?: number;
}

export function isAgentWorking(
	input: Pick<ChatRowsInput, "agentActive" | "streaming" | "compacting">,
): boolean {
	// 压缩可能发生在 run 内；agentActive 不代表此刻正在生成回复。
	if (input.compacting) return false;
	const { streaming } = input;
	const hasRunningWork = Boolean(
		streaming?.tools.some((t) => t.state === "running") ||
			streaming?.subagentRuns.some((r) => r.status === "running" || r.status === "queued"),
	);
	return input.agentActive && (!streaming?.text.trim() || hasRunningWork);
}

/**
 * 已提交消息的 MetaItem 缓存（WeakMap，键 = 消息对象）：
 * 历史 MessageList 每次渲染都重跑 buildChatRows，若 items 里的元素每次都是新字面量，
 * MetaGroup 的 memo 比较器会永远失败 → 历史折叠组随每条流式 delta 全量重渲染
 * （重建 ToolCallCard 元素 + summarizeArgs 正则，随历史长度线性放大）。
 * 消息对象不可变（替换必新建对象），以对象身份为键安全；loadHistory 重建 → 新键、旧项 GC。
 */
const committedMetaCache = new WeakMap<Extract<UIMessage, { kind: "assistant" }>, MetaItem>();
function committedMetaItem(message: Extract<UIMessage, { kind: "assistant" }>): MetaItem {
	let item = committedMetaCache.get(message);
	if (!item) {
		item = { sourceId: message.id, thinking: message.thinking, tools: message.tools };
		committedMetaCache.set(message, item);
	}
	return item;
}

export interface TurnDiffRowsOptions {
	/** 每轮文件变更（桌面 deriveTurnChanges 产出；不传 = 无 timer 时行退化为有变更才出现，lan-web 路径） */
	turnChanges?: TurnChanges[];
	/** 每轮计时（桌面 deriveTurnTimings 产出；不传 = 不产 timer 行） */
	turnTimings?: TurnTiming[];
	/** 进场动画目标轮（桌面 MessageList 的 baseline 逻辑算出） */
	enteringTurn?: string | number | null;
}

type StreamingBodyRow = Extract<ChatRow, { kind: "message" }> & {
	message: Extract<UIMessage, { kind: "assistant" }>;
};

export interface ChatRowsProjection {
	/** Replaced on structural invalidation; the live body's text here is only the initial snapshot. */
	layout: readonly ChatRow[];
	/** Use this row in place of layout[index] when rendering or reading the live content. */
	body?: { index: number; row: StreamingBodyRow };
}

/** Cache is scoped to one installed history. Inputs (including nested stream fields) are immutable. */
export function createChatRowsProjector(sessionId: string) {
	let previous:
		| { input: ChatRowsInput; opts?: TurnDiffRowsOptions; projection: ChatRowsProjection }
		| undefined;
	return (input: ChatRowsInput, now: number, opts?: TurnDiffRowsOptions): ChatRowsProjection => {
		const streaming = input.streaming;
		const before = previous?.input;
		if (
			previous &&
			before &&
			before.messages === input.messages &&
			before.agentActive === input.agentActive &&
			before.compacting === input.compacting &&
			before.runEndedAt === input.runEndedAt &&
			previous.opts === opts
		) {
			const { layout, body } = previous.projection;
			if (!body && before.streaming === streaming) return previous.projection;
			if (
				streaming &&
				before.streaming &&
				Boolean(streaming.text.trim()) === Boolean(body) &&
				sameStreamApartFromBody(before.streaming, streaming)
			) {
				// Whitespace does not show a body or introduce a grouping boundary.
				if (!body) return previous.projection;
				const row = body.row;
				const projection = {
					layout,
					body: {
						index: body.index,
						row: { ...row, message: { ...row.message, text: streaming.text, timestamp: now } },
					},
				};
				previous = { input, opts, projection };
				return projection;
			}
		}

		const layout = buildChatRows(input, sessionId, now, opts);
		const index = layout.findLastIndex(isStreamingBody);
		const row = layout[index];
		const projection: ChatRowsProjection = isStreamingBody(row)
			? { layout, body: { index, row } }
			: { layout };
		previous = { input, opts, projection };
		return projection;
	};
}

function isStreamingBody(row: ChatRow | undefined): row is StreamingBodyRow {
	return row?.kind === "message" && row.streaming && row.message.kind === "assistant";
}

function sameStreamApartFromBody(before: StreamingState, after: StreamingState): boolean {
	if (before === after) return true;
	const keys = Object.keys(before) as (keyof StreamingState)[];
	return (
		keys.length === Object.keys(after).length &&
		keys.every((key) => key === "text" || (Object.hasOwn(after, key) && before[key] === after[key]))
	);
}

export function buildChatRows(
	transcript: ChatRowsInput,
	sessionId: string,
	now: number = Date.now(),
	opts?: TurnDiffRowsOptions,
): ChatRow[] {
	const { streaming } = transcript;
	const hasStreamingText = Boolean(streaming?.text.trim());
	// 空白块保留在原始消息中，但不能成为显示分组的正文边界。
	const streamingTextIdx = hasStreamingText ? (streaming?.textBlockIndex ?? null) : null;
	const agentWorking = isAgentWorking(transcript);
	const rows: ChatRow[] = [];
	let metaItems: MetaItem[] = [];

	/**
	 * 轮次末段正文 id 集合：以 user 消息为轮次边界，每轮（agent 一次回复）只给最后一段正文
	 * 挂操作行——中间多段是工具循环里的自言自语，全部挂按钮噪音太大。
	 * agentActive 期间本轮尚未定稿，末段先不挂（agent_end 后自然出现）。
	 */
	const turnFinalTextIds = new Set<string>();
	const turnIds: string[] = [];
	let lastTextId: string | null = null;
	for (const message of transcript.messages) {
		if (message.kind === "user" && message.pending === true && message.steering) continue;
		if (message.kind === "user") {
			turnIds.push(message.id);
			if (lastTextId) turnFinalTextIds.add(lastTextId);
			lastTextId = null;
			continue;
		}
		if (message.kind === "assistant" && message.text.trim()) lastTextId = message.id;
	}
	if (!transcript.agentActive && lastTextId) turnFinalTextIds.add(lastTextId);

	/** 组序号只在稳定用户轮次内计数，前插不改变既有组key；streaming→committed仍保留key。 */
	let groupIndex = 0;
	let groupTurnId = `prefix:${transcript.messages[0]?.id ?? "empty"}`;
	const flushMeta = (isLatest = false, forceEmpty = false, subagentCount = 0): void => {
		if (metaItems.length === 0 && !forceEmpty && subagentCount === 0) return;
		const endImmediately = transcript.compacting || hasStreamingText || !transcript.agentActive;
		const activeSubagent =
			isLatest && agentWorking && streaming
				? Object.entries(streaming.subagentByToolCallId)
						.filter(
							([, placement]) =>
								(streamingTextIdx == null ||
									(placement.blockIndex != null && placement.blockIndex > streamingTextIdx)) &&
								streaming.subagentRuns
									.slice(placement.start, placement.start + placement.count)
									.some((run) => run.status === "queued" || run.status === "running"),
						)
						.sort((a, b) => (b[1].blockIndex ?? -1) - (a[1].blockIndex ?? -1))[0]
				: undefined;
		rows.push({
			kind: "metaGroup",
			key: `meta-${sessionId}-${groupTurnId}-g${groupIndex++}`,
			items: metaItems,
			working: isLatest && agentWorking,
			endImmediately,
			subagentCount,
			...(activeSubagent && streaming
				? {
						activeSubagent: {
							id: activeSubagent[0],
							sourceId: streaming.id,
							blockIndex: activeSubagent[1].blockIndex,
						},
					}
				: {}),
		});
		metaItems = [];
	};

	// 轮末行（桌面路径）：位置式插入——turn i 的行插到第 i+1 条 user 行之前，最后一轮追加到行序列末尾；
	// 尾部若有 system 通知行（压缩分割线等），则插到它们**前面**（通知是轮结束后的事，详见 footerInsertAt）。
	// （不锚消息行：轮末 assistant 无正文时会被吸进折叠组，没有独立行可锚。streaming 中的轮次工具未固化
	// 进 messages，天然不满足「turn_end 后才出现」）传了 turnTimings 则每轮必产行（计时恒显，diff 条件渲染）；
	// 只传 turnChanges（lan-web 老路径）则保持原行为：有文件变更才产行。
	const { turnChanges, turnTimings, enteringTurn } = opts ?? {};
	const changeByTurn = turnChanges
		? new Map(turnChanges.map((tc) => [tc.turnId ?? `legacy:${tc.turnIndex}`, tc]))
		: null;
	const timingByTurn = turnTimings
		? new Map(turnTimings.map((tt) => [tt.turnId ?? `legacy:${tt.turnIndex}`, tt]))
		: null;
	const changesFor = (index: number) =>
		changeByTurn?.get(turnIds[index] ?? "") ?? changeByTurn?.get(`legacy:${index}`);
	const timingFor = (index: number) =>
		timingByTurn?.get(turnIds[index] ?? "") ?? timingByTurn?.get(`legacy:${index}`);
	let userRowCount = 0;
	/**
	 * 轮末行的插入点：放到尾部的「通知块」之前。
	 *
	 * 计时行是这一轮的收尾，而 system 行（压缩分割线 / 互斥提示）说的是轮结束后发生的事，
	 * 应该落在计时行**下面**（用户反馈：压缩分割线不该插在计时行上面）。
	 * 块内还允许夹带「无内容的 working 指示行」—— 压缩结束后 run 继续时可能追一条空组，
	 * 它属于正在发生的事，跟 system 行一起留在计时行下面（压缩进行中不显示 working）。
	 * 尾部**没有 system 行**时不挪（否则会把普通的 thinking 指示行翻到计时行下面）。
	 */
	const footerInsertAt = (): number => {
		let start = rows.length;
		let hasSystem = false;
		while (start > 0) {
			const prev = rows[start - 1];
			const isSystem = prev?.kind === "message" && prev.message.kind === "system";
			const isEmptyMeta = prev?.kind === "metaGroup" && prev.items.length === 0 && prev.subagentCount === 0;
			if (!isSystem && !isEmptyMeta) break;
			if (isSystem) hasSystem = true;
			start--;
		}
		return hasSystem ? start : rows.length;
	};
	const pushTurnDiffRow = (turnIndex: number, running: boolean): void => {
		const at = footerInsertAt();
		rows.splice(at, 0, {
			kind: "turnDiff",
			key: `turn-diff-${sessionId}-${turnIds[turnIndex] ?? turnIndex}`,
			changes: changesFor(turnIndex),
			timing: timingFor(turnIndex),
			running,
			// 前一行是折叠组（纯工具轮/被打断轮无正文，组自带 -mb-4 对消 gap）→ chip 不再上提
			afterMetaGroup: rows[at - 1]?.kind === "metaGroup",
			entering: turnIds[turnIndex] === enteringTurn || turnIndex === enteringTurn,
		});
	};
	const hasFooterRow = (turnIndex: number): boolean => Boolean(changesFor(turnIndex) || timingFor(turnIndex));

	// 引导中的气泡是“已经说出去、还没被模型看到”的最后一条：不参与轮次边界（不算一条 user 轮），
	// 渲染时放到流式正文和轮末行之后，否则会插到正在输出的回复上方。
	const steeringPending: UIMessage[] = [];

	for (const message of transcript.messages) {
		if (message.kind === "user" && message.pending === true && message.steering) {
			steeringPending.push(message);
			continue;
		}
		if (message.kind === "subagent") {
			// 子代理结果发生在调用工具之后：无论该轮是否还有普通工具/思考，都先落一条所属的
			// 折叠状态行，再紧接卡片。不能回补“上一个”组，否则纯子代理轮会跳到前一轮顶部。
			flushMeta(false, false, message.runs.length);
			rows.push({
				kind: "message",
				key: message.id,
				message,
				metaInGroup: false,
				showActions: false,
				streaming: false,
			});
			continue;
		}
		if (message.kind !== "assistant") {
			flushMeta();
			if (message.kind === "user") {
				groupTurnId = message.id;
				groupIndex = 0;
			}
			if (message.kind === "user" && (changeByTurn || timingByTurn)) {
				if (hasFooterRow(userRowCount - 1)) pushTurnDiffRow(userRowCount - 1, false);
				userRowCount++;
			}
			rows.push({
				kind: "message",
				key: message.id,
				message,
				metaInGroup: false,
				showActions: false,
				streaming: false,
			});
			continue;
		}
		// 思考/工具（含正文消息自带的）全部进当前组（缓存复用，保证 items 元素引用跨渲染稳定）
		if (message.thinking || message.tools.length > 0) {
			metaItems.push(committedMetaItem(message));
		}
		// 正文是边界：组关闭，正文独立成行（meta 已并入组）
		if (message.text.trim()) {
			flushMeta();
			rows.push({
				kind: "message",
				key: message.id,
				message,
				metaInGroup: true,
				showActions: turnFinalTextIds.has(message.id),
				streaming: false,
			});
		}
	}

	const currentActivity = streaming ? latestGroupActivity(streaming, streamingTextIdx) : EMPTY_ACTIVITY;
	const resultGroups = streaming ? splitStreamingResults(streaming, streamingTextIdx) : null;
	if (streaming && resultGroups) {
		// 正文起点锚：同 turn 的工具按 blockIndex 分「正文前/正文后」两组，保住 text→toolCall 交错时序
		//（与 finalizeStreaming 的拆分一致）；正文出现后 pre 组立即结束，post 组成为最新组接收 working 信号
		const textIdx = streamingTextIdx;
		const { beforeRuns, beforeImages } = resultGroups;
		const preTools =
			textIdx == null ? streaming.tools : streaming.tools.filter((t) => (t.blockIndex ?? 0) < textIdx);
		const postTools = textIdx == null ? [] : streaming.tools.filter((t) => (t.blockIndex ?? 0) > textIdx);
		if (streaming.thinking || preTools.length > 0) {
			metaItems.push({
				sourceId:
					hasStreamingText && (beforeRuns.length || beforeImages.length)
						? `${streaming.id}:meta`
						: streaming.id,
				thinking: streaming.thinking,
				tools: preTools,
				nestedActivities: textIdx == null ? streaming.nestedActivities : undefined,
				// 正文已出现时 pre 组被强制结束（endImmediately），不再携带活动序列；未出正文时维持现状
				activity: textIdx == null ? streaming.activity : undefined,
			});
		}
		if (hasStreamingText) {
			flushMeta(false, false, beforeRuns.length);
			if (beforeRuns.length)
				rows.push({ kind: "streamingSubagents", key: `${streaming.id}:subagents:before`, runs: beforeRuns });
			rows.push({
				kind: "message",
				key: streaming.id,
				message: {
					kind: "assistant",
					id: streaming.id,
					text: streaming.text,
					thinking: streaming.thinking,
					tools: streaming.tools,
					timestamp: now,
				},
				metaInGroup: true,
				showActions: false,
				streaming: true,
			});
		}
		// 正文后的工具进新组（成为最新组）：working 预览行继续显示最新活动
		if (postTools.length > 0) {
			metaItems.push({
				sourceId: streaming.id,
				thinking: "",
				tools: postTools,
				nestedActivities: streaming.nestedActivities,
				activity: currentActivity,
			});
		}
	}
	// 最新组无内容但仍在工作（正文已出、工具/子代理执行中）：挂上流式活动序列，预览行继续显示最新活动
	if (metaItems.length === 0 && agentWorking && streaming && currentActivity.length > 0) {
		metaItems.push({ sourceId: streaming.id, thinking: "", tools: [], activity: currentActivity });
	}
	// 流式子代理也属于当前最后一条状态行：先 flush 状态行、后挂卡片行，避免卡片倒挂在折叠行上方。
	const streamingSubagentRuns = (hasStreamingText ? resultGroups?.afterRuns : resultGroups?.beforeRuns) ?? [];
	flushMeta(true, agentWorking, streamingSubagentRuns.length);
	if (streamingSubagentRuns.length > 0) {
		rows.push({ kind: "streamingSubagents", key: "streaming-subagents", runs: streamingSubagentRuns });
	}
	// 最后一轮（无下一条 user 行）的行追加到行序列末尾；running = agent 仍在该轮工作（timer 跳动）
	if (changeByTurn || timingByTurn) {
		if (hasFooterRow(userRowCount - 1)) pushTurnDiffRow(userRowCount - 1, transcript.agentActive);
	}
	for (const message of steeringPending)
		rows.push({
			kind: "message",
			key: message.id,
			message,
			metaInGroup: false,
			showActions: false,
			streaming: false,
		});
	return rows;
}
