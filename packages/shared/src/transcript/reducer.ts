import { ASK_USER_TOOL_NAME, type AskUserReceipt, readAskUserReceipt } from "../ask-user";
import { channelWakeDetails } from "../channel-wakeup";
import { readChartDetails } from "../chart";
import { readAudioInfo, readComposerDocument } from "../composer-document";
import { buildStreamGuardUiError, type UiError } from "../errors";
import { readMemoryTaskId } from "../memory";
import { modelGenerationStats } from "../model-generation";
import { scheduleToolStatus } from "../scheduled-tasks";
import { type ImageInput, readLegacyCompactionPause, type SessionEvent } from "../session";
import { parseExpandedSkillInvocation } from "../skill-invocation";
import { extractSubagentRuns, subagentUiStatus } from "../subagent";
import { sameSubagentData, sameSubagentUi } from "../subagent-equality";
import { readSubagentInputText } from "../subagent-input";
import { extractTodos, TODO_TOOL_NAME } from "../todo";
import {
	emptyStreaming,
	extractEditPatch,
	extractExecutionDelta,
	extractShowImage,
	findLastIndex,
	newMessageId,
	newToolKey,
	parseArgs,
	splitStreamingResults,
	toolNameFromPartial,
	updateThinkingActivity,
	updateToolActivity,
} from "./helpers";
import { buildRoundErrorCard, isLlmErrorRound } from "./llm-errors";
import { goalSubmissionMessage } from "./mapping";
import { syncSteeringUserMessages } from "./pending-user";
import type {
	CompactionUiState,
	SessionTranscriptState,
	StreamingState,
	SubagentRunUi,
	UIMessage,
	UIToolCall,
} from "./types";

/** 追加一条消息（messages 展开微样板收敛；输入 state 其余字段原样保留） */
function appendMessage(state: SessionTranscriptState, message: UIMessage): SessionTranscriptState {
	return { ...state, messages: [...state.messages, message] };
}

/** 流式容器变换（守卫 + spread 微样板收敛）：无容器/容器未变均返回原 state 引用（no-op 契约） */
function withStreaming(
	state: SessionTranscriptState,
	fn: (streaming: StreamingState) => StreamingState,
): SessionTranscriptState {
	if (!state.streaming) return state;
	const streaming = fn(state.streaming);
	if (streaming === state.streaming) return state;
	return { ...state, streaming };
}

/** 按 toolCallId 定点补丁工具条目（无命中原样返回） */
function patchStreamingTool(
	tools: UIToolCall[],
	toolCallId: string,
	patch: (tool: UIToolCall) => UIToolCall,
): UIToolCall[] {
	return tools.map((t) => (t.id === toolCallId ? patch(t) : t));
}

// SDK 嵌套编号给出同一根调用内的派发位置；不用于图片所有权定位。
function imagePosition(tools: UIToolCall[], callId: string | undefined): [number, number] {
	const root = tools.find(
		(t) => t.id === callId || (t.name === "codemode" && t.id && callId?.startsWith(`${t.id}/`)),
	);
	if (!root) return [Number.MAX_SAFE_INTEGER, 0];
	const nested = callId === root.id ? 0 : Number(callId?.slice((root.id?.length ?? 0) + 1));
	return [root.blockIndex ?? tools.indexOf(root), Number.isSafeInteger(nested) ? nested : 0];
}

// 两份结果均已校验，只在当前调用的成功状态中复用同内容的引用。
function reuseChart(tool: UIToolCall, chart: UIToolCall["chart"]): UIToolCall["chart"] {
	return tool.state === "done" && tool.chart && chart && JSON.stringify(tool.chart) === JSON.stringify(chart)
		? tool.chart
		: chart;
}

function reuseAskUser(tool: UIToolCall, receipt: AskUserReceipt | null): AskUserReceipt | undefined {
	if (!receipt) return undefined;
	return tool.askUser && JSON.stringify(tool.askUser) === JSON.stringify(receipt) ? tool.askUser : receipt;
}

/** 结构化展示结果随 toolResult 写回流式工具：断线重放与 turn_end 结果补齐同一入口 */
function applyDisplayToolResult(state: SessionTranscriptState, result: unknown): SessionTranscriptState {
	if (!result || typeof result !== "object") return state;
	const raw = result as { toolCallId?: unknown; isError?: unknown; details?: unknown };
	if (typeof raw.toolCallId !== "string") return state;
	const chart = raw.isError === false ? readChartDetails(raw.details) : null;
	const receipt = raw.isError === false ? readAskUserReceipt(raw.details) : null;
	return withStreaming(state, (streaming) => {
		let changed = false;
		const tools = patchStreamingTool(streaming.tools, raw.toolCallId as string, (tool) => {
			if (raw.isError !== true && raw.isError !== false) return tool;
			if (tool.name === "read") {
				const audio = raw.isError ? undefined : readAudioInfo(raw.details);
				if (!audio || tool.readAudio?.digest === audio.digest) return tool;
				changed = true;
				return { ...tool, state: "done", readAudio: audio };
			}
			if (tool.name === ASK_USER_TOOL_NAME) {
				const askUser = reuseAskUser(tool, receipt);
				const nextState = raw.isError ? "error" : "done";
				if (tool.state === nextState && tool.askUser === askUser) return tool;
				changed = true;
				const { askUser: _previous, ...rest } = tool;
				return { ...rest, state: nextState, ...(askUser ? { askUser } : {}) };
			}
			if (tool.name === "schedule") {
				const scheduleStatus = raw.isError
					? "error"
					: (scheduleToolStatus(raw.details) ?? tool.scheduleStatus);
				const nextState = raw.isError ? "error" : "done";
				if (tool.scheduleStatus === scheduleStatus && tool.state === nextState) return tool;
				changed = true;
				return { ...tool, state: nextState, scheduleStatus };
			}
			if (tool.name !== "show_chart") return tool;
			const nextChart = reuseChart(tool, chart ?? undefined);
			const nextState = raw.isError ? "error" : "done";
			if (tool.state === nextState && tool.chart === nextChart) return tool;
			changed = true;
			const { chart: _previous, ...rest } = tool;
			return { ...rest, state: nextState, ...(nextChart ? { chart: nextChart } : {}) };
		});
		return changed ? { ...streaming, tools } : streaming;
	});
}

/** message_update 二级分派：流式容器内文本/思考/工具调用增量（无容器分支由 withStreaming 守卫） */
/** message_update 的载荷（SDK 流式增量事件） */
type AssistantStreamEvent = Extract<SessionEvent, { type: "message_update" }>["assistantMessageEvent"];

function applyAssistantMessageUpdate(streaming: StreamingState, e: AssistantStreamEvent): StreamingState {
	switch (e.type) {
		case "text_delta": {
			const text = streaming.text + e.delta;
			return {
				...streaming,
				text,
				// 首个非纯空白正文块位置 = 正文起点锚；原始空白仍保留在 text 中。
				textBlockIndex: text.trim() ? (streaming.textBlockIndex ?? e.contentIndex) : null,
			};
		}
		case "thinking_delta":
			return {
				...streaming,
				thinking: streaming.thinking + e.delta,
				activity: updateThinkingActivity(streaming.activity, e.contentIndex, (text) => text + e.delta),
			};
		case "toolcall_start": {
			const name = toolNameFromPartial(e.partial, e.contentIndex);
			const tools = [
				...streaming.tools,
				{
					key: newToolKey(),
					id: "",
					name,
					args: "",
					output: "",
					state: "running" as const,
					blockIndex: e.contentIndex,
				},
			];
			return {
				...streaming,
				tools,
				toolByContentIndex: {
					...streaming.toolByContentIndex,
					[e.contentIndex]: tools.length - 1,
				},
				activeToolIndex: tools.length - 1,
				activity: [
					...streaming.activity,
					{ id: `c${e.contentIndex}`, kind: "tool" as const, name, args: "" },
				],
			};
		}
		case "toolcall_delta": {
			const tools = [...streaming.tools];
			const idx =
				streaming.toolByContentIndex[e.contentIndex] ??
				(streaming.activeToolIndex >= 0 ? streaming.activeToolIndex : tools.length - 1);
			const tool = tools[idx];
			if (!tool) return streaming;
			tools[idx] = { ...tool, args: tool.args + e.delta };
			return {
				...streaming,
				tools,
				activity: updateToolActivity(streaming.activity, e.contentIndex, (a) => a + e.delta),
			};
		}
		case "toolcall_end": {
			const tools = [...streaming.tools];
			const idx =
				streaming.toolByContentIndex[e.contentIndex] ??
				(streaming.activeToolIndex >= 0 ? streaming.activeToolIndex : tools.length - 1);
			const target = idx >= 0 ? idx : tools.findIndex((t) => t.id === e.toolCall.id);
			const tool = tools[target];
			if (!tool) return streaming;
			const args = parseArgs(e.toolCall.arguments);
			tools[target] = {
				...tool,
				id: e.toolCall.id,
				name: e.toolCall.name || tool.name,
				args,
			};
			const activity = streaming.activity.map((entry) =>
				entry.id === `c${e.contentIndex}` && entry.kind === "tool"
					? { ...entry, name: e.toolCall.name || entry.name, args }
					: entry,
			);
			return { ...streaming, tools, activity, activeToolIndex: -1 };
		}
		default:
			return streaming;
	}
}

function finalizeStreaming(
	state: SessionTranscriptState,
	response?: unknown,
	markdownImages?: import("../chat-media").MarkdownImages,
): SessionTranscriptState {
	const { streaming } = state;
	if (!streaming) return state;
	const hasResponse = (response as { role?: unknown } | undefined)?.role === "assistant";
	const generation = hasResponse ? modelGenerationStats(response) : undefined;
	const messages = [...state.messages];
	const hasVisibleText = Boolean(streaming.text.trim());
	const textIdx = hasVisibleText ? streaming.textBlockIndex : null;
	const split = splitStreamingResults(streaming, textIdx);
	const runsMessage = (runs: SubagentRunUi[]): UIMessage[] =>
		runs.length ? [{ kind: "subagent", id: newMessageId(), runs, timestamp: Date.now() }] : [];
	const imageMessages = (images: StreamingState["pendingImages"]): UIMessage[] =>
		images.map(({ images, paths, toolCallId }) => ({
			kind: "image",
			id: newMessageId(),
			images,
			paths,
			toolCallId,
			timestamp: Date.now(),
		}));
	const before = [...runsMessage(split.beforeRuns), ...imageMessages(split.beforeImages)];
	const after = [...runsMessage(split.afterRuns), ...imageMessages(split.afterImages)];
	const postTools = textIdx == null ? [] : streaming.tools.filter((t) => (t.blockIndex ?? 0) > textIdx);
	const preTools =
		textIdx == null ? streaming.tools : streaming.tools.filter((t) => (t.blockIndex ?? 0) < textIdx);
	const hasMain = streaming.text || streaming.thinking || preTools.length || hasResponse;
	if (hasMain) {
		if (hasVisibleText && before.length) {
			const hasMeta = streaming.thinking.length > 0 || preTools.length > 0;
			if (hasMeta)
				messages.push({
					kind: "assistant",
					id: `${streaming.id}:meta`,
					text: "",
					thinking: streaming.thinking,
					tools: preTools,
					...(generation ? { generation } : {}),
					timestamp: Date.now(),
				});
			messages.push(...before);
			messages.push({
				kind: "assistant",
				id: streaming.id,
				text: streaming.text,
				...(markdownImages ? { markdownImages } : {}),
				thinking: "",
				tools: [],
				...(hasMeta ? { generation: null } : generation ? { generation } : {}),
				timestamp: Date.now(),
			});
		} else {
			messages.push({
				kind: "assistant",
				id: streaming.id,
				text: streaming.text,
				...(markdownImages ? { markdownImages } : {}),
				thinking: streaming.thinking,
				tools: preTools,
				...(generation ? { generation } : {}),
				timestamp: Date.now(),
			});
			messages.push(...before);
		}
	} else messages.push(...before);
	if (postTools.length)
		messages.push({
			kind: "assistant",
			id: newMessageId(),
			text: "",
			thinking: "",
			tools: postTools,
			generation: null,
			timestamp: Date.now(),
		});
	messages.push(...after);
	return { ...state, messages, streaming: null };
}

/** 错误卡落地 + 清 pending（agent_end 最终失败 / agent_settled 竞底 / guard trip 共用） */
function commitLlmErrorCard(state: SessionTranscriptState, error: UiError): SessionTranscriptState {
	return {
		...state,
		pendingLlmError: null,
		messages: [
			...state.messages,
			{ kind: "error" as const, id: newMessageId(), text: "", timestamp: error.timestamp, error },
		],
	};
}

/**
 * reducer 处理的顶层事件类型清单（与 reduceEvent switch 分支一一对应；
 * LAN sanitize 白名单等下游从这里派生，加测试断言防漂移——见 transcript reducer 测试）。
 */
export const REDUCED_EVENT_TYPES = [
	"agent_start",
	"agent_end",
	"agent_settled",
	"turn_start",
	"turn_end",
	"message_start",
	"message_update",
	"message_end",
	"tool_execution_start",
	"tool_execution_update",
	"tool_execution_end",
	"queue_update",
	"pending_messages",
	"compaction_start",
	"compaction_end",
	"compaction_pause",
	"channel_wake_pause",
	"goal_update",
	"summarization_retry_scheduled",
	"summarization_retry_attempt_start",
	"summarization_retry_finished",
	"subagent_mutex",
	"subagent_update",
	"subagent_report_pending",
	"auto_retry_start",
	"auto_retry_end",
	"stream_guard_tripped",
] as const;

export type ReducedEventTypeName = (typeof REDUCED_EVENT_TYPES)[number];

/**
 * pi 事件 → UI 状态 reducer。
 * 事件经 IPC 原样转发（AgentSessionEvent），本函数纯函数化应用。
 */
function mapStable<T>(items: T[], project: (item: T) => T): T[] {
	const next = items.map(project);
	return next.every((item, index) => item === items[index]) ? items : next;
}

export function applySubagentSnapshot(
	state: SessionTranscriptState,
	runs: import("../subagent").SubagentRunData[],
): SessionTranscriptState {
	const previous = state.subagents;
	const byId = new Map((previous ?? []).filter((run) => run.shortId).map((run) => [run.shortId, run]));
	const canonical = runs.map((run, index) => {
		const prior = run.shortId ? byId.get(run.shortId) : previous?.[index];
		return prior && sameSubagentData(prior, run) ? prior : run;
	});
	const subagents =
		previous &&
		previous.length === canonical.length &&
		canonical.every((run, index) => run === previous[index])
			? previous
			: canonical;
	const current = new Map(subagents.filter((run) => run.shortId).map((run) => [run.shortId, run]));
	const update = (run: SubagentRunUi): SubagentRunUi => {
		const next = run.shortId && current.get(run.shortId);
		if (!next) return run;
		const candidate = { ...run, ...next, status: subagentUiStatus(next.status) };
		return sameSubagentUi(run, candidate) ? run : candidate;
	};
	const messages = mapStable(state.messages, (message) => {
		if (message.kind !== "subagent") return message;
		const updated = mapStable(message.runs, update);
		return updated === message.runs ? message : { ...message, runs: updated };
	});
	let streaming = state.streaming;
	if (streaming) {
		const updated = mapStable(streaming.subagentRuns, update);
		if (updated !== streaming.subagentRuns) streaming = { ...streaming, subagentRuns: updated };
	}
	return subagents === previous && messages === state.messages && streaming === state.streaming
		? state
		: { ...state, subagents, messages, streaming };
}

export function reduceEvent(state: SessionTranscriptState, event: SessionEvent): SessionTranscriptState {
	switch (event.type) {
		case "subagent_update":
			return applySubagentSnapshot(state, event.runs);
		case "subagent_report_pending":
			return state.subagentReportPending === event.pending
				? state
				: { ...state, subagentReportPending: event.pending };
		case "stream_guard_tripped": {
			// 熔断显形：warning 卡（含 verdict detail）；同轮 pending 的 LLM 错误卡不再落（熔断卡是唯一解释）
			// 先 finalize 再落卡——熔断发生在流式中途（message_update 触发），partial 正文必须先固化在卡前
			const card = buildStreamGuardUiError(event.verdict);
			const final = finalizeStreaming(state);
			return appendMessage(
				{ ...final, pendingLlmError: null },
				{
					kind: "error" as const,
					id: newMessageId(),
					text: "",
					timestamp: card.timestamp,
					error: card,
				},
			);
		}
		case "subagent_mutex": {
			// 同一扩展的通知只保留一条：每次 openSession 都会重发互斥事件，而 loadHistory 会保留系统通知
			if (
				state.messages.some(
					(message) => message.kind === "system" && message.mutex?.extensionPath === event.extensionPath,
				)
			)
				return state;
			return appendMessage(state, {
				kind: "system" as const,
				id: newMessageId(),
				text: "",
				timestamp: Date.now(),
				mutex: { extensionPath: event.extensionPath, tools: event.tools },
			});
		}
		case "agent_start":
			return {
				...state,
				// 任何新 run 都使旧失败失效，即使随后立即取消、没有可见正文也不能复用旧卡。
				messages: state.messages.map((message) => {
					if (message.kind !== "error" || !message.error.retryTarget) return message;
					const { retryTarget: _target, ...error } = message.error;
					return { ...message, error };
				}),
				phase: "streaming",
				agentActive: true,
				compactionPause: null,
				streaming: emptyStreaming(),
				// 新 run 开工：上一 run 的定格戳作废（防旧戳被 max 到新轮）
				runEndedAt: undefined,
			};
		case "turn_start": {
			// 每轮新的 assistant 消息（多轮工具循环）前重置累积容器并回到 streaming；
			// 上一轮内容已由 turn_end 提交，否则后续 message_update/tool_execution_* 会被丢弃
			return {
				...state,
				phase: "streaming",
				streaming: emptyStreaming(),
			};
		}
		case "message_end": {
			// Providers may emit only a final snapshot, or leave a partial tool slot unfinished.
			// Bind roots before tool execution so nested displays never depend on text deltas.
			const message = event.message;
			if (message.role === "toolResult") return applyDisplayToolResult(state, message);
			if (message.role !== "assistant") return state;
			return withStreaming(state, (streaming) => {
				const tools = [...streaming.tools];
				message.content.forEach((block, blockIndex) => {
					if (block.type !== "toolCall") return;
					const index = tools.findIndex(
						(tool) => tool.id === block.id || (!tool.id && tool.blockIndex === blockIndex),
					);
					if (
						index < 0 &&
						(streaming.subagentByToolCallId[block.id] || streaming.finishedToolCallIds?.includes(block.id))
					)
						return;
					const fields = { id: block.id, name: block.name, args: parseArgs(block.arguments), blockIndex };
					const existing = tools[index];
					if (existing) tools[index] = { ...existing, ...fields };
					else tools.push({ ...fields, key: newToolKey(), output: "", state: "running" });
				});
				const textBlockIndex = message.content.findIndex(
					(block) => block.type === "text" && block.text.trim(),
				);
				return {
					...streaming,
					text: message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join(""),
					thinking: message.content
						.flatMap((block) => (block.type === "thinking" ? [block.thinking] : []))
						.join(""),
					textBlockIndex: textBlockIndex < 0 ? null : textBlockIndex,
					tools: tools.sort((a, b) => (a.blockIndex ?? 0) - (b.blockIndex ?? 0)),
				};
			});
		}
		case "message_start": {
			if (event.message.role === "toolResult") return applyDisplayToolResult(state, event.message);
			const parentText = readSubagentInputText(event.message);
			if (parentText !== null)
				return appendMessage(state, {
					kind: "user",
					fromParentAgent: true,
					id: newMessageId(),
					text: parentText,
					images: [],
					timestamp: event.message.timestamp ?? Date.now(),
				});
			const wake = channelWakeDetails(event.message);
			if (wake)
				return appendMessage(state, {
					kind: "system",
					id: newMessageId(),
					text: "",
					timestamp: event.message.timestamp ?? Date.now(),
					channelWake: wake,
				});
			// 防御：assistant 消息开始但容器不存在时（如 turn_start 缺失）补建
			if (event.message.role === "assistant" && !state.streaming) {
				state = {
					...state,
					streaming: emptyStreaming(),
				};
			}
			if (event.message.role !== "user") return state;
			const content = event.message.content;
			const text =
				typeof content === "string"
					? content
					: content
							.filter((c) => c.type === "text")
							.map((c) => (c as { text: string }).text)
							.join("");
			const document = readComposerDocument(event.message);
			const invocation = document ? null : parseExpandedSkillInvocation(text);
			const images: ImageInput[] = Array.isArray(content)
				? content
						.filter((c) => c.type === "image" && (c as { data?: string }).data)
						.map((c) => ({
							data: (c as { data: string }).data,
							mimeType: (c as { mimeType?: string }).mimeType ?? "image/png",
						}))
				: [];
			const message: UIMessage = {
				kind: "user",
				...(document ? { document } : {}),
				id: newMessageId(),
				text: invocation ? (invocation.args ?? "") : text,
				images,
				timestamp: event.message.timestamp ?? Date.now(),
				...(invocation
					? {
							skill: { name: invocation.name, args: invocation.args },
							sourceText: text,
						}
					: {}),
			};
			// 乐观回显认领：本次发送已本地插了一条同位置气泡（appendOptimisticUserMessage），
			// 权威消息到达就**原位替换**（不追加）——气泡不闪、不重排，缩略图换成权威那版。
			// 暂停后人工恢复会留下多个 pending，SDK 按受理顺序发布旧队列与新消息；
			// 从最后一条已确认用户消息之后，认领最早的 pending（忽略夹入的系统通知）。
			// 不比较文本：模板/skill 展开会改正文，用户也可能确实连发相同内容。
			let pendingIndex = -1;
			for (let index = state.messages.length - 1; index >= 0; index--) {
				const candidate = state.messages[index];
				if (candidate?.kind !== "user") continue;
				if (!candidate.pending) break;
				pendingIndex = index;
			}
			if (pendingIndex >= 0) {
				return {
					...state,
					messages: [
						...state.messages.slice(0, pendingIndex),
						message,
						...state.messages.slice(pendingIndex + 1),
					],
				};
			}
			return { ...state, messages: [...state.messages, message] };
		}
		case "message_update": {
			const update = event.assistantMessageEvent;
			// 开始请求不代表恢复；收到有效思考或正文后才撤下重试提示。
			if (
				state.retrying &&
				(update.type === "text_delta" || update.type === "thinking_delta") &&
				update.delta.trim().length > 0
			) {
				state = { ...state, retrying: null };
			}
			return withStreaming(state, (streaming) =>
				applyAssistantMessageUpdate(streaming, event.assistantMessageEvent),
			);
		}
		case "tool_execution_start":
			return withStreaming(state, (streaming) => {
				if (streaming.finishedToolCallIds?.includes(event.toolCallId)) return streaming;
				if (event.parentToolCallId) {
					const active = streaming.nestedActivities ?? [];
					if (active.some((a) => a.id === event.toolCallId)) return streaming;
					const rootId =
						active.find((a) => a.id === event.parentToolCallId)?.rootId ?? event.parentToolCallId;
					if (
						streaming.tools.some(
							(t) =>
								t.id === rootId &&
								t.name === "codemode" &&
								t.state === "running" &&
								t.startedAt !== undefined,
						)
					) {
						const activity = {
							rootId,
							id: event.toolCallId,
							name: event.toolName,
							startedAt: Date.now(),
							args:
								event.toolName === "bash"
									? parseArgs({ command: event.args?.command })
									: event.toolName === "schedule"
										? parseArgs({ action: event.args?.action })
										: undefined,
						};
						streaming = { ...streaming, nestedActivities: [...active, activity] };
					}
				}
				// subagent：单代理或 parallel tasks 都从折叠区移出建独立工作中行；
				// management（action）/workflowScript（可能后台）/subagent_wait 不走独立行。
				const startArgs = (event.args ?? {}) as {
					action?: unknown;
					agent?: unknown;
					title?: unknown;
					task?: unknown;
					tasks?: Array<{ agent?: unknown; title?: unknown; task?: unknown }>;
				};
				const parallelTasks = Array.isArray(startArgs.tasks) ? startArgs.tasks : [];
				const runInputs =
					event.toolName === "subagent" && startArgs.action == null
						? parallelTasks.length
							? parallelTasks
							: typeof startArgs.task === "string" || typeof startArgs.agent === "string"
								? [{ agent: startArgs.agent, title: startArgs.title, task: startArgs.task }]
								: []
						: [];
				if (runInputs.length > 0) {
					if (streaming.subagentByToolCallId[event.toolCallId]) return streaming;
					const start = streaming.subagentRuns.length;
					const [position] = imagePosition(streaming.tools, event.toolCallId);
					const callOrder = Object.keys(streaming.subagentByToolCallId).length;
					const blockIndex = position === Number.MAX_SAFE_INTEGER ? undefined : position;
					const runs: SubagentRunUi[] = runInputs.map((input, index) => ({
						key: `${event.toolCallId}:${index}`,
						agent: typeof input.agent === "string" && input.agent.length > 0 ? input.agent : "worker",
						title: typeof input.title === "string" && input.title.length > 0 ? input.title : undefined,
						task: typeof input.task === "string" && input.task.length > 0 ? input.task : undefined,
						status: "queued",
						index: runInputs.length > 1 ? index + 1 : undefined,
					}));
					// ticker 摘条（spec §9.0）：subagent 不进 Working 预览行——toolcall_start 已在
					// activity 留了 `c${blockIndex}` 条目，移出折叠区时同步摘除
					const removedTool = streaming.tools.find((t) => t.id === event.toolCallId);
					const activity =
						removedTool?.blockIndex != null
							? streaming.activity.filter((a) => a.id !== `c${removedTool.blockIndex}`)
							: streaming.activity;
					return {
						...streaming,
						tools: streaming.tools.filter((t) => t.id !== event.toolCallId),
						activity,
						subagentRuns: [...streaming.subagentRuns, ...runs],
						subagentByToolCallId: {
							...streaming.subagentByToolCallId,
							[event.toolCallId]: { start, count: runs.length, blockIndex, callOrder },
						},
					};
				}
				// 嵌套图表只有真实 codemode 根调用可提供来源；派生项仅存在于 UI。
				const root =
					event.toolName === "show_chart" && !streaming.tools.some((t) => t.id === event.toolCallId)
						? streaming.tools.find(
								(t) => t.name === "codemode" && t.id && event.toolCallId.startsWith(`${t.id}/`),
							)
						: undefined;
				const tools = root
					? [
							...streaming.tools,
							{
								key: newToolKey(),
								id: event.toolCallId,
								name: "show_chart",
								args: parseArgs(event.args),
								output: "",
								state: "running" as const,
								blockIndex: root.blockIndex,
								activityRootId: root.id,
							},
						].sort(
							(a, b) => (a.blockIndex ?? Number.MAX_SAFE_INTEGER) - (b.blockIndex ?? Number.MAX_SAFE_INTEGER),
						)
					: streaming.tools;
				return {
					...streaming,
					tools: patchStreamingTool(tools, event.toolCallId, (t) => ({
						...t,
						state: "running" as const,
						startedAt: t.startedAt ?? Date.now(),
					})),
				};
			});
		case "tool_execution_update":
			if (state.streaming?.finishedToolCallIds?.includes(event.toolCallId)) return state;
			return withStreaming(state, (streaming) => {
				if (event.toolName === "memory_query") {
					const memoryTaskId = readMemoryTaskId(
						event.toolName,
						(event.partialResult as { details?: unknown } | null)?.details,
					);
					if (memoryTaskId)
						return {
							...streaming,
							tools: patchStreamingTool(streaming.tools, event.toolCallId, (tool) => ({
								...tool,
								memoryTaskId,
							})),
						};
				}
				const delta = extractExecutionDelta(event.partialResult);
				const placement = streaming.subagentByToolCallId[event.toolCallId];
				const progress = placement
					? extractSubagentRuns((event.partialResult as { details?: unknown } | null | undefined)?.details)
					: null;
				let subagentRuns = streaming.subagentRuns;
				if (placement && progress) {
					const rawResults = (event.partialResult as { details?: { results?: Array<{ status?: unknown }> } })
						?.details?.results;
					const next = [...subagentRuns];
					progress.forEach((update, offset) => {
						const index = placement.start + offset;
						const current = offset < placement.count ? next[index] : undefined;
						if (current)
							next[index] = {
								...current,
								...update,
								key: current.key,
								// 旧执行器的部分结果无 status，exitCode=-1 只代表尚在运行。
								status:
									rawResults?.[offset]?.status == null && update.exitCode === -1
										? "running"
										: subagentUiStatus(update.status),
							};
					});
					subagentRuns = next;
				}
				if (!delta && subagentRuns === streaming.subagentRuns) return streaming;
				const rawToolOutputs = delta
					? {
							...streaming.rawToolOutputs,
							[event.toolCallId]:
								(streaming.rawToolOutputs?.[event.toolCallId] ??
									streaming.tools.find((tool) => tool.id === event.toolCallId)?.output ??
									"") + delta,
						}
					: streaming.rawToolOutputs;
				const tools = delta
					? patchStreamingTool(streaming.tools, event.toolCallId, (tool) => ({
							...tool,
							output: rawToolOutputs?.[event.toolCallId] ?? "",
						}))
					: streaming.tools;
				return { ...streaming, tools, rawToolOutputs, subagentRuns };
			});
		case "tool_execution_end": {
			if (state.streaming?.finishedToolCallIds?.includes(event.toolCallId)) {
				// 图表仍须接受权威终态撤销；不重新追加状态型结果或任务。
				return event.toolName === "show_chart"
					? applyDisplayToolResult(state, {
							...(event.result as object),
							toolCallId: event.toolCallId,
							isError: event.isError,
						})
					: state;
			}
			if (state.streaming) {
				state = {
					...state,
					streaming: {
						...state.streaming,
						nestedActivities: state.streaming.nestedActivities?.flatMap((activity) => {
							if (activity.rootId === event.toolCallId) return [];
							if (activity.id !== event.toolCallId) return [activity];
							const outcome =
								activity.name === "schedule" &&
								(event.isError
									? "error"
									: scheduleToolStatus((event.result as { details?: unknown } | undefined)?.details));
							return outcome ? [{ ...activity, scheduleStatus: outcome }] : [];
						}),
						finishedToolCallIds: [...(state.streaming.finishedToolCallIds ?? []), event.toolCallId],
					},
				};
			}
			// todo 工具：全量替换会话任务列表（含空数组=清空）。不随 turn_end 清理、
			// 不被 loadHistory 重置 —— 在 streaming 守卫之前处理，容错无流式容器的情况
			let next = state;
			if (event.toolName === TODO_TOOL_NAME && !event.isError) {
				const todos = extractTodos((event.result as { details?: unknown } | null | undefined)?.details);
				if (todos) next = { ...state, todos };
			}
			const streaming = next.streaming;
			if (!streaming) return next;
			const extracted = extractSubagentRuns(
				(event.result as { details?: unknown } | null | undefined)?.details,
			)?.map(
				(run) => state.subagents?.find((current) => run.shortId && current.shortId === run.shortId) ?? run,
			);
			const placement = streaming.subagentByToolCallId[event.toolCallId];
			if (placement !== undefined || (extracted && extracted.length > 0)) {
				// 独立子代理行：已知占位更新 / 结构检测兜底；一次调用可有多个子代理（fanout）
				const start = placement?.start ?? streaming.subagentRuns.length;
				const count = placement?.count ?? 0;
				const before = streaming.subagentRuns.slice(0, start);
				const after = placement ? streaming.subagentRuns.slice(start + count) : [];
				const placeholders = placement ? streaming.subagentRuns.slice(start, start + count) : [];
				const runs: SubagentRunUi[] =
					extracted && extracted.length > 0
						? extracted.map((run, index) => ({
								...run,
								status: subagentUiStatus(run.status),
								key: `${event.toolCallId}:${index}`,
							}))
						: placeholders.map((placeholder) => ({
								key: placeholder.key,
								agent: placeholder.agent,
								title: placeholder.title,
								task: placeholder.task,
								status: event.isError ? ("error" as const) : ("done" as const),
							}));
				// 终态保留布局来源，但不再接受进度；数量变化时同步调整其他调用的区间。
				const [position] = imagePosition(streaming.tools, event.toolCallId);
				const subagentByToolCallId = Object.fromEntries(
					Object.entries(streaming.subagentByToolCallId)
						.filter(([id]) => id !== event.toolCallId)
						.map(([id, other]) => [
							id,
							placement && other.start > start
								? { ...other, start: other.start + runs.length - count }
								: other,
						]),
				);
				subagentByToolCallId[event.toolCallId] = {
					start,
					count: runs.length,
					blockIndex: placement?.blockIndex ?? (position === Number.MAX_SAFE_INTEGER ? undefined : position),
					callOrder: placement?.callOrder ?? Object.keys(subagentByToolCallId).length,
				};
				// ticker 摘条（兑底分支同 spec §9.0）：start 未建占位时工具仍在折叠区/activity 里
				const endedTool = streaming.tools.find((t) => t.id === event.toolCallId);
				const activity =
					endedTool?.blockIndex != null
						? streaming.activity.filter((a) => a.id !== `c${endedTool.blockIndex}`)
						: streaming.activity;
				return {
					...next,
					streaming: {
						...streaming,
						tools: streaming.tools.filter((t) => t.id !== event.toolCallId),
						activity,
						subagentRuns: [...before, ...runs, ...after],
						subagentByToolCallId,
					},
				};
			}
			// edit 工具成功 → 存 unified patch（turn-diff chip / diff 侧栏数据源）
			const editPatch = event.toolName === "edit" && !event.isError ? extractEditPatch(event.result) : null;
			const details = (event.result as { details?: unknown } | undefined)?.details;
			const readAudio = event.toolName === "read" && !event.isError ? readAudioInfo(details) : undefined;
			const memoryTaskId = readMemoryTaskId(event.toolName, details);
			const chart = event.toolName === "show_chart" && !event.isError ? readChartDetails(details) : null;
			const receipt =
				event.toolName === ASK_USER_TOOL_NAME && !event.isError ? readAskUserReceipt(details) : null;
			const tools = patchStreamingTool(streaming.tools, event.toolCallId, (t) => ({
				...t,
				state: (event.isError ? "error" : "done") as "error" | "done",
				// 执行结束时刻（轮次计时 deriveTurnTimings 的结束分量）
				endedAt: Date.now(),
				...(editPatch ? { diff: editPatch } : {}),
				...(readAudio ? { readAudio } : {}),
				...(event.toolName === "schedule"
					? { scheduleStatus: event.isError ? "error" : (scheduleToolStatus(details) ?? t.scheduleStatus) }
					: {}),
				...(event.toolName === "show_chart" ? { chart: reuseChart(t, chart ?? undefined) } : {}),
				...(memoryTaskId ? { memoryTaskId } : {}),
				...(receipt ? { askUser: reuseAskUser(t, receipt) } : {}),
			}));
			// show_image：图片先入 pendingImages 缓冲，turn_end 固化时排在 assistant 消息之后
			const shown = event.toolName === "show_image" && !event.isError ? extractShowImage(event.result) : null;
			return {
				...next,
				streaming: {
					...streaming,
					tools,
					pendingImages:
						shown && !streaming.pendingImages.some((image) => image.toolCallId === event.toolCallId)
							? [
									...streaming.pendingImages,
									{
										...shown,
										toolCallId: event.toolCallId,
										blockIndex: imagePosition(tools, event.toolCallId)[0],
									},
								].sort((a, b) => {
									const [aRoot, aNested] = imagePosition(tools, a.toolCallId);
									const [bRoot, bNested] = imagePosition(tools, b.toolCallId);
									return aRoot - bRoot || aNested - bNested;
								})
							: streaming.pendingImages,
				},
			};
		}
		case "auto_retry_start":
			// 自动重试瞬时状态行（不落卡；成功恢复不留痕，最终失败由 turn_end/agent_end 落卡）
			return {
				...state,
				retrying: { attempt: event.attempt, maxAttempts: event.maxAttempts, delayMs: event.delayMs },
			};
		case "auto_retry_end":
			return { ...state, retrying: null };
		case "turn_end": {
			const withResults = event.toolResults?.reduce(applyDisplayToolResult, state) ?? state;
			const final = finalizeStreaming({ ...withResults, phase: "idle" }, event.message, event.markdownImages);
			// LLM 错误轮：不当场落卡，挂 pending 等 agent_end 的 willRetry 判定（决策 D1：
			// SDK 每个 retry 轮都发 turn_end(error)，只有最终失败才落卡；判定与 replay 路径
			// 共用 isLlmErrorRound——live/replay 唯一事实源，llm-errors.ts）
			const message = event.message as {
				role?: unknown;
				stopReason?: unknown;
				errorMessage?: unknown;
				timestamp?: number;
			};
			if (isLlmErrorRound(message)) {
				return {
					...final,
					pendingLlmError: buildRoundErrorCard({ ...message, entryId: event.retryEntryId }),
				};
			}
			return final;
		}
		case "agent_end": {
			const final = finalizeStreaming({
				...state,
				phase: event.willRetry ? "streaming" : "idle",
				// willRetry 还会继续 → 保持工作中；否则 run 结束（含中止）
				agentActive: event.willRetry ? state.agentActive : false,
				// run 真正终结（非重试中）才盖定格戳：agent_end 晚于最后一条消息落地，
				// 取 max 后保证计时单调不回退
				...(event.willRetry ? {} : { runEndedAt: Date.now() }),
			});
			// 决策 D1：willRetry=true → 继续重试，丢弃本轮的 pending 错误卡；
			// willRetry=false → 最终失败，落卡（位置 = 该轮 assistant 消息之后）
			if (final.pendingLlmError && !event.willRetry) return commitLlmErrorCard(final, final.pendingLlmError);
			return final.pendingLlmError ? { ...final, pendingLlmError: null } : final;
		}
		case "agent_settled": {
			// 竞赛路径竞底：agent_end 缺失时（异常流）pending 仍要落卡，不留隐患。
			// 正常路径 agent_end 已处理（willRetry=false 落卡 / true 丢弃），此处 pending 恒为 null，零成本检查
			const final = finalizeStreaming({
				...state,
				phase: "idle",
				agentActive: false,
				retrying: null,
				runEndedAt: Date.now(),
			});
			return final.pendingLlmError ? commitLlmErrorCard(final, final.pendingLlmError) : final;
		}
		case "pending_messages": {
			// Percho 投影：投递、清空、逐条操作、跨进程快照都推新数组（SDK queue_update 只留作 SDK 侧事实）
			const next = { ...state, pendingMessages: [...event.pendingMessages] };
			// 引导气泡的存在依据就是这个列表：这条没了（已投递 / 被清空）就收掉，新出现的就补上
			return syncSteeringUserMessages(next);
		}
		case "queue_update":
			return state;
		case "channel_wake_pause":
			return { ...state, channelWakePause: event.pause };
		case "goal_update": {
			const { goal, submission } = event;
			let next: SessionTranscriptState = { ...state, goal };
			if (
				submission &&
				!state.messages.some((m) => m.kind === "user" && m.goalSubmissionId === submission.id)
			)
				next = appendMessage(next, goalSubmissionMessage(submission));
			if (goal?.status !== "completed" || (state.goal?.id === goal.id && state.goal.status === "completed"))
				return next;
			return appendMessage(next, {
				kind: "system",
				id: newMessageId(),
				text: "",
				timestamp: Date.now(),
				goalCompleted: goal.text,
			});
		}
		case "compaction_pause": {
			const pause = readLegacyCompactionPause(event.pause);
			return pause
				? {
						...state,
						compactionPause: pause,
						compacting: false,
						phase: "idle",
						agentActive: false,
						retrying: null,
						summarizationRetry: null,
					}
				: { ...state, compactionPause: null };
		}
		case "summarization_retry_scheduled":
			return {
				...state,
				summarizationRetry: {
					attempt: event.attempt,
					maxAttempts: event.maxAttempts,
					delayMs: event.delayMs,
				},
			};
		case "summarization_retry_attempt_start":
			return state.summarizationRetry
				? { ...state, summarizationRetry: { ...state.summarizationRetry, delayMs: 0 } }
				: state;
		case "summarization_retry_finished":
			return { ...state, summarizationRetry: null };
		case "compaction_start": {
			const pending: UIMessage = {
				kind: "system",
				id: `compaction-${Date.now()}-${state.messages.length}`,
				text: "",
				timestamp: Date.now(),
				compact: { status: "running", reason: event.reason },
			};
			return { ...state, compacting: true, messages: [...state.messages, pending] };
		}
		case "compaction_end": {
			state = { ...state, summarizationRetry: null };
			// SDK errorMessage 自带 "Compaction failed: " 前缀，与 i18n 的「压缩失败：」重复，剥掉
			const errorMessage = event.errorMessage?.replace(/^Compaction failed:\s*/i, "");
			const info: CompactionUiState = event.aborted
				? { status: "cancelled", reason: event.reason }
				: event.errorMessage
					? { status: "error", reason: event.reason, errorMessage }
					: {
							status: "done",
							reason: event.reason,
							summary: event.result?.summary,
							tokensBefore: event.result?.tokensBefore,
							tokensAfter: event.result?.estimatedTokensAfter,
						};
			// 更新进行中的压缩消息（同一 id），否则追加
			const idx = findLastIndex(
				state.messages,
				(m) => m.kind === "system" && m.compact?.status === "running",
			);
			if (idx >= 0) {
				const messages = state.messages.map((m, i) =>
					i === idx ? ({ ...m, compact: info } as UIMessage) : m,
				);
				return { ...state, compacting: false, messages };
			}
			const entry: UIMessage = {
				kind: "system",
				id: `compaction-${Date.now()}-${state.messages.length}`,
				text: "",
				timestamp: Date.now(),
				compact: info,
			};
			return appendMessage({ ...state, compacting: false }, entry);
		}
		default:
			return state;
	}
}
