import { parseSessionEntries, type SessionEntry, type SessionManager } from "@earendil-works/pi-coding-agent";
import {
	ASK_USER_TOOL_NAME,
	channelWakeDetails,
	composerDocumentText,
	displayImagesFromDetails,
	extractSubagentRuns,
	type GoalSubmission,
	type ImageInput,
	isReferenceImage,
	MARKDOWN_IMAGES,
	modelGenerationStats,
	parseExpandedSkillInvocation,
	readAskUserReceipt,
	readAudioInfo,
	readChartDetails,
	readComposerDocument,
	readMemoryTaskId,
	readSubagentInputText,
	type SessionMessage,
	type SessionToolCall,
	SUBAGENT_INPUT_CUSTOM_TYPE,
} from "@percho/shared";
import { goalSubmission, readGoalRecord } from "./goal-record";
import { hasSavedResultRead } from "./legacy-tool-results";
import { projectUiResults } from "./ui-result-history";

/**
 * pi 消息 → 中立 SessionMessage 的纯函数集（历史回放 / fork / recall / 导出共用）。
 * 不依赖 PiBackend 实例状态，可独立单测（见 test/recall.test.ts）。
 */

/** 消息 content 块（pi-ai 结构，仅读取所需字段） */
export interface ContentBlock {
	type: string;
	text?: string;
	thinking?: string;
	id?: string;
	name?: string;
	arguments?: Record<string, unknown>;
	data?: string;
	mimeType?: string;
}

const projectedGoalSubmission = Symbol("projected-goal-submission");

export interface RawMessage {
	[projectedGoalSubmission]?: GoalSubmission;
	role: string;
	/** 由 entry 外壳注入，绝不从 message 的同名持久字段采信。 */
	sourceEntryId?: string;
	/** 仅由当前分支的 context_edit 事实派生，不采信 message 的同名持久字段。 */
	sourceErrorOmitted?: boolean;
	perchoInput?: unknown;
	content?: string | ContentBlock[];
	toolCallId?: string;
	isError?: boolean;
	timestamp?: number;
	/** 工具结果结构化详情（show_image 在此带图片；模型不可见） */
	details?: unknown;
	/** toolResult 消息的工具名（getTodos 扫 todo 结果用） */
	toolName?: string;
	/** custom 消息的自定义类型（getTodos 扫 todo-reminder 恢复消息用） */
	customType?: string;
	/** LLM 停因（assistant 消息；"error" 时历史回放产错误卡；旧会话文件无此字段 → undefined） */
	stopReason?: string;
	/** 模型输出用量与生成耗时，旧记录可能缺失。 */
	usage?: { output?: number };
	durationMs?: number;
	/** LLM 错误详情（stopReason==="error" 时存在） */
	errorMessage?: string;
	/** 压缩回放标记（合成项，role==="compaction"）：摘要正文 */
	summary?: string;
	/** 压缩回放标记：压缩前 token 数 */
	tokensBefore?: number;
}

/** show_image toolResult.details → { images, paths }（兼容旧单图 { path, image } 形状；不符返回 null） */
const showImageFromDetails = displayImagesFromDetails;

export function blockText(content: string | ContentBlock[] | undefined): string {
	if (typeof content === "string") return content;
	return (content ?? [])
		.filter((c) => c.type === "text" && c.text)
		.map((c) => c.text ?? "")
		.join("");
}

export function blockThinking(content: ContentBlock[] | undefined): string {
	return (content ?? [])
		.filter((c) => c.type === "thinking" && c.thinking)
		.map((c) => c.thinking ?? "")
		.join("");
}

export function blockToolCalls(
	content: ContentBlock[] | undefined,
): Array<{ tool: SessionToolCall; index: number }> {
	return (content ?? [])
		.map((c, index) => ({ c, index }))
		.filter(({ c }) => c.type === "toolCall" && c.id)
		.map(({ c, index }) => ({
			tool: {
				id: c.id ?? "",
				name: c.name ?? "tool",
				args: JSON.stringify(c.arguments ?? {}),
				output: "",
				isError: false,
			},
			index,
		}));
}

export function blockImages(content: string | ContentBlock[] | undefined): ImageInput[] {
	if (typeof content === "string") return [];
	return (content ?? [])
		.filter((c) => c.type === "image" && c.data)
		.map((c) => ({ data: c.data as string, mimeType: (c.mimeType as string) ?? "image/png" }));
}

export function deriveUserMessage(raw: RawMessage) {
	const sourceText = blockText(raw.content);
	const document = readComposerDocument(raw);
	const invocation = document ? null : parseExpandedSkillInvocation(sourceText);
	return {
		sourceText,
		document,
		invocation,
		text: document ? composerDocumentText(document) : invocation ? (invocation.args ?? "") : sourceText,
	};
}

/**
 * 解析撤回目标 user entry：entryId 直接校验（非 user 消息拒绝）；否则按 text（+timestamp
 * 优先比对）从分支尾部向前匹配最近一条 user 消息 entry（实时消息无 entryId 时兜底）。
 * 导出供单测：只依赖 SessionManager 的只读接口。
 */
export function resolveRecallEntryId(
	sm: Pick<SessionManager, "getEntry" | "getBranch">,
	ref: { entryId?: string; text?: string; timestamp?: number },
): string {
	if (ref.entryId) {
		const e = sm.getEntry(ref.entryId);
		if (!e) throw new Error("Recall target message not found");
		if (e.type !== "message" || (e.message as RawMessage).role !== "user") {
			throw new Error("Recall target is not a user message");
		}
		return ref.entryId;
	}
	if (ref.text !== undefined || ref.timestamp !== undefined) {
		const branch = sm.getBranch();
		for (let i = branch.length - 1; i >= 0; i--) {
			const e = branch[i];
			if (e?.type !== "message") continue;
			const m = e.message as RawMessage;
			if (m.role !== "user") continue;
			// timestamp 同时给出时必须相等（毫秒碰撞军见，双重锚定防同文消息错配）
			if (ref.timestamp !== undefined && m.timestamp !== ref.timestamp) continue;
			if (ref.text !== undefined && blockText(m.content) !== ref.text) {
				const document = readComposerDocument(m);
				if (!document || composerDocumentText(document) !== ref.text) continue;
			}
			return e.id;
		}
	}
	throw new Error("Recall target message not found");
}

/** 解析 fork 目标 entry：entryId 直接校验；否则按正文文本从分支尾部向前匹配 assistant 消息 */
export function resolveForkEntryId(
	sm: Pick<SessionManager, "getEntry" | "getBranch">,
	ref: { entryId?: string; text?: string },
): string {
	if (ref.entryId) {
		const e = sm.getEntry(ref.entryId);
		if (e) {
			// 只接受 assistant 消息作为 fork 点（与 text 分支同语义）；user/tool 条目拒绝防破坏分支结构（B7）
			if (e.type !== "message" || (e.message as RawMessage).role !== "assistant") {
				throw new Error("Fork target is not an assistant message");
			}
			return ref.entryId;
		}
		// entryId 未命中（如实时消息 entryId 缺失/已失效）→ 走 text 兑底
	}
	if (ref.text) {
		const branch = sm.getBranch();
		for (let i = branch.length - 1; i >= 0; i--) {
			const e = branch[i];
			if (e?.type !== "message") continue;
			const m = e.message as RawMessage;
			if (m.role !== "assistant") continue;
			if (blockText(m.content) === ref.text) return e.id;
		}
	}
	throw new Error("Fork target message not found");
}

/**
 * 只读解析会话文件内容（LAN 历史会话透视用）：不走 SessionManager.open（可能迁移写盘），
 * 纯函数 parseSessionEntries + 从文件末尾（leaf tip）沿 parentId 回溯出当前分支。
 * 分支语义与 getBranch() 一致：只保留当前分支上的消息。
 */
export function readSessionMessagesFromContent(content: string): SessionMessage[] {
	return toBranchSessionMessages(readSessionBranchFromContent(content));
}

export function readSessionBranchFromContent(content: string, expectedSessionId?: string): SessionEntry[] {
	const entries = parseSessionEntries(content);
	if (
		expectedSessionId !== undefined &&
		(entries[0]?.type !== "session" || entries[0].id !== expectedSessionId)
	)
		throw new Error("Session source identity changed");
	// 当前分支：从最后一条 entry（leaf）沿 parentId 回溯
	const byId = new Map<string, (typeof entries)[number]>();
	for (const entry of entries) {
		if (entry.type !== "session") byId.set(entry.id, entry);
	}
	const branch: SessionEntry[] = [];
	let cursor = entries.length > 0 ? entries[entries.length - 1] : null;
	while (cursor && cursor.type !== "session") {
		branch.push(cursor);
		byId.delete(cursor.id);
		cursor = cursor.parentId ? (byId.get(cursor.parentId) ?? null) : null;
	}
	return branch.reverse();
}

/**
 * 当前分支 → UI 历史消息。必须读 getBranch() 的完整持久历史，而不是
 * AgentSession.messages（后者是发给模型的上下文，compaction 后会裁掉旧消息）。
 *
 * compaction entry 也按分支顺序插回去：压缩分割线的位置就是 entry 在树上的位置
 * （压缩发生时 entry 追加在当时的 leaf 之后），重开会话才能看到当时压过。
 */
export function toBranchSessionMessages(
	branch: readonly SessionEntry[],
	ownerSessionId?: string,
	uiResultSource: readonly SessionEntry[] = branch,
): SessionMessage[] {
	// 摊平成「消息 + 压缩标记」混合流后再走 toSessionMessages：toolResult 靠 toolCallId 配对，
	// 标记插在中间不影响回填；assignEntryIds 只认 user/assistant，自动跳过标记
	// SDK 重试/恢复会保留失败原文，并用 context_edit(null) 持久省略该次尝试。
	// 只影响最终错误卡判定，不将上下文投影的删改应用到完整 UI 历史。
	const omitted = new Set<string>();
	for (const entry of branch) {
		if (entry.type !== "context_edit") continue;
		if (entry.replacement === null) omitted.add(entry.targetId);
		else omitted.delete(entry.targetId);
	}
	const raw: unknown[] = [];
	for (const entry of branch) {
		if (entry.type === "message")
			raw.push({
				...entry.message,
				sourceEntryId: entry.id,
				sourceErrorOmitted: omitted.has(entry.id),
			});
		else if (entry.type === "compaction") raw.push(compactionMarker(entry));
		else if (entry.type === "custom") {
			const record = readGoalRecord(entry);
			const submission = goalSubmission(record);
			if (submission) raw.push({ role: "user", [projectedGoalSubmission]: submission });
			const goal = record?.goal;
			if (goal?.status === "completed")
				raw.push({
					role: "goal-completed",
					content: goal.text,
					timestamp: Date.parse(entry.timestamp),
					sourceEntryId: entry.id,
				});
		} else if (
			entry.type === "custom_message" &&
			entry.customType === SUBAGENT_INPUT_CUSTOM_TYPE &&
			entry.display
		)
			raw.push({
				role: "custom",
				customType: entry.customType,
				content: entry.content,
				details: entry.details,
				sourceEntryId: entry.id,
				timestamp: new Date(entry.timestamp).getTime(),
			});
	}
	const messages = projectUiResults(toSessionMessages(raw, ownerSessionId), uiResultSource, ownerSessionId);
	assignEntryIds(messages, branch);
	const snapshots = new Map<string, import("@percho/shared").MarkdownImages>();
	for (const entry of uiResultSource) {
		if (entry.type !== "custom" || entry.customType !== MARKDOWN_IMAGES) continue;
		const data = entry.data as { version?: number; sourceEntryId?: string; payload?: unknown } | null;
		if (data?.version !== 1 || !data.sourceEntryId) continue;
		const payload = displayImagesFromDetails(data.payload);
		if (!payload) continue;
		snapshots.set(
			data.sourceEntryId,
			payload.images.flatMap((image, i) => {
				const path = payload.paths?.[i];
				return path && isReferenceImage(image) && image.id === `asset:${image.revision}`
					? [{ path, asset: image.revision }]
					: [];
			}),
		);
	}
	if (snapshots.size)
		for (const m of messages) {
			if (m.role === "assistant" && m.text && m.entryId && snapshots.has(m.entryId))
				m.markdownImages = snapshots.get(m.entryId);
		}
	return messages;
}

/** compaction entry → 回放标记（entry timestamp 是 ISO 串，SessionMessage 用 ms；坏值退化成当前时刻） */
function compactionMarker(entry: Extract<SessionEntry, { type: "compaction" }>): RawMessage {
	const parsed = entry.timestamp ? Date.parse(entry.timestamp) : Number.NaN;
	return {
		role: "compaction",
		sourceEntryId: entry.id,
		timestamp: Number.isNaN(parsed) ? Date.now() : parsed,
		...(entry.summary ? { summary: entry.summary } : {}),
		...(typeof entry.tokensBefore === "number" ? { tokensBefore: entry.tokensBefore } : {}),
	};
}

/**
 * pi 消息 → 中立 SessionMessage 列表。
 * toolResult 消息单独出现（带 toolCallId），把输出回填到对应工具卡片。
 */
export function toSessionMessages(
	rawMessages: readonly unknown[],
	ownerSessionId?: string,
): SessionMessage[] {
	const out: SessionMessage[] = [];
	const toolById = new Map<string, SessionToolCall>();
	for (const raw of rawMessages as RawMessage[]) {
		const start = out.length;
		try {
			const submission = raw[projectedGoalSubmission];
			if (submission) {
				out.push({
					role: "user",
					goalSubmissionId: submission.id,
					text: submission.text,
					timestamp: submission.timestamp,
					thinking: "",
					tools: [],
					images: [],
				});
				continue;
			}
			if (raw.role === "goal-completed" && typeof raw.content === "string") {
				out.push({ role: "goal-completed", text: raw.content, timestamp: raw.timestamp ?? Date.now() });
				continue;
			}
			const parentText = readSubagentInputText(raw);
			if (parentText !== null) {
				out.push({
					role: "user",
					fromParentAgent: true,
					...(raw.sourceEntryId ? { entryId: raw.sourceEntryId } : {}),
					text: parentText,
					thinking: "",
					tools: [],
					images: [],
					timestamp: raw.timestamp ?? Date.now(),
				});
				continue;
			}
			const wake = channelWakeDetails(raw);
			if (wake) {
				out.push({
					role: "channel-wakeup",
					text: "",
					topics: wake.topics,
					timestamp: raw.timestamp ?? Date.now(),
				});
				continue;
			}
			if (raw.role === "compaction") {
				// 历史回放的压缩分割线（实时路径由 compaction_start/end 事件产生）
				out.push({
					role: "compaction",
					timestamp: raw.timestamp ?? Date.now(),
					...(raw.summary ? { summary: raw.summary } : {}),
					...(typeof raw.tokensBefore === "number" ? { tokensBefore: raw.tokensBefore } : {}),
				});
				continue;
			}
			if (raw.role === "user") {
				const { sourceText, document, invocation, text } = deriveUserMessage(raw);
				out.push({
					role: "user",
					...(raw.sourceEntryId ? { entryId: raw.sourceEntryId } : {}),
					text,
					...(document ? { document, sourceText } : {}),
					thinking: "",
					tools: [],
					images: blockImages(raw.content),
					timestamp: raw.timestamp ?? Date.now(),
					...(invocation ? { skill: { name: invocation.name, args: invocation.args }, sourceText } : {}),
				});
				continue;
			}
			if (raw.role === "assistant") {
				const content = Array.isArray(raw.content) ? raw.content : [];
				const toolBlocks = blockToolCalls(content);
				const tools = toolBlocks.map((b) => b.tool);
				for (const tool of tools) {
					tool.missingResult = true;
					toolById.set(tool.id, tool);
				}
				const text = blockText(raw.content);
				const generation = modelGenerationStats(raw);
				const errorFields = {
					...(raw.stopReason ? { stopReason: raw.stopReason } : {}),
					...(raw.stopReason === "error" && raw.sourceErrorOmitted === true ? { errorOmitted: true } : {}),
					...(typeof raw.errorMessage === "string" && raw.errorMessage.length > 0
						? { errorMessage: raw.errorMessage }
						: {}),
				};
				// 正文后的工具（块序在首个非空白 text 块之后，同 turn 内 text→toolCall 交错）：拆成独立 meta 消息
				// 排在正文消息之后，与 renderer finalizeStreaming 的拆分一致——否则渲染时会被倒挂到正文上方
				const textIndex = content.findIndex((c) => c?.type === "text" && c.text?.trim());
				const postBlocks = text && textIndex >= 0 ? toolBlocks.filter((b) => b.index > textIndex) : [];
				if (postBlocks.length > 0) {
					const preTools = toolBlocks.filter((b) => b.index < textIndex).map((b) => b.tool);
					const timestamp = raw.timestamp ?? Date.now();
					if (text || preTools.length > 0) {
						out.push({
							role: "assistant",
							text,
							thinking: blockThinking(content),
							tools: preTools,
							...(generation ? { generation } : {}),
							images: [],
							timestamp,
						});
					}
					out.push({
						role: "assistant",
						text: "",
						thinking: "",
						tools: postBlocks.map((b) => b.tool),
						generation: null,
						images: [],
						timestamp,
						...errorFields,
					});
					continue;
				}
				const message: SessionMessage = {
					role: "assistant",
					text,
					thinking: blockThinking(content),
					tools,
					...(generation ? { generation } : {}),
					images: [],
					timestamp: raw.timestamp ?? Date.now(),
					...errorFields,
				};
				// 真实空回复也是请求：保留未知统计，避免把缺失请求跳过后误显整轮均速。
				// 无内容的 assistant 不生成可见行；错误卡仍按 stopReason/errorMessage 派生。
				out.push(message);
				continue;
			}
			if (raw.role === "toolResult") {
				const tool = raw.toolCallId ? toolById.get(raw.toolCallId) : undefined;
				if (tool) {
					delete tool.missingResult;
					tool.output = blockText(raw.content);
					if (hasSavedResultRead(tool.name, raw.details)) tool.fullSessionOnly = true;
					tool.isError = raw.isError === true;
					if (tool.name === "read" && !tool.isError) {
						const audio = readAudioInfo(raw.details);
						if (audio) tool.readAudio = audio;
					}
					const memoryTaskId = readMemoryTaskId(tool.name, raw.details);
					if (memoryTaskId) tool.memoryTaskId = memoryTaskId;
					if (tool.name === "show_chart") {
						delete tool.chart;
						const chart = !tool.isError ? readChartDetails(raw.details) : null;
						if (chart) tool.chart = chart;
					}
					if (tool.name === ASK_USER_TOOL_NAME) {
						delete tool.askUser;
						const receipt = !tool.isError ? readAskUserReceipt(raw.details) : null;
						if (receipt) tool.askUser = receipt;
					}
					// 工具执行结束时刻（entry 自带；轮次计时 deriveTurnTimings 的历史回放数据源）
					if (typeof raw.timestamp === "number") tool.endedAt = raw.timestamp;
					// edit：unified patch 提取进 SessionToolCall.diff（diff 侧栏历史回放数据源；模型不可见）
					if (tool.name === "edit" && !tool.isError) {
						const patch = (raw.details as { patch?: unknown } | undefined)?.patch;
						if (typeof patch === "string" && patch.length > 0) tool.diff = patch;
					}
					// show_image：图片从 details 提取为独立图片消息（紧随其 assistant 消息之后）
					if (tool.name === "show_image" && !tool.isError) {
						const shown = showImageFromDetails(raw.details);
						if (shown) {
							out.push({
								role: "image",
								images: shown.images.map((image) =>
									isReferenceImage(image) && ownerSessionId ? { ...image, ownerSessionId } : image,
								),
								...(raw.sourceEntryId ? { entryId: raw.sourceEntryId } : {}),
								...(ownerSessionId ? { ownerSessionId } : {}),
								paths: shown.paths,
								timestamp: raw.timestamp ?? Date.now(),
							});
						}
					}
					// subagent：details 带 results/sessionFile → 独立子代理消息（结构检测，不依赖工具名）
					if (!tool.isError || tool.name === "subagent") {
						const runs = extractSubagentRuns(raw.details);
						if (runs) {
							out.push({
								role: "subagent",
								runs,
								timestamp: raw.timestamp ?? Date.now(),
							});
						}
					}
				}
			}
		} finally {
			if (raw.sourceEntryId)
				for (let index = start; index < out.length; index++) {
					const message = out[index];
					if (!message) continue;
					message.entryId = raw.sourceEntryId;
					message.historyId = `entry:${ownerSessionId ? `${encodeURIComponent(ownerSessionId)}:` : ""}${raw.sourceEntryId}:${index - start}`;
				}
		}
	}
	return out;
}

/**
 * 配对消息与会话树 entry id（assistant 供 fork 定位、user 供撤回定位）：branch 上
 * 同角色消息 entry 按 timestamp 建队列，与上下文消息同序消费；compaction 只截断更早
 * entry，不影响配对。user/assistant 分开建表，避免同 ms 碰撞时串角色。
 * 原地修改 messages 的 entryId 字段。
 */
export function assignEntryIds(messages: SessionMessage[], branch: readonly SessionEntry[]): void {
	const assistantByTimestamp = new Map<number, string[]>();
	const userByTimestamp = new Map<number, string[]>();
	for (const e of branch) {
		if (e.type !== "message") continue;
		const m = e.message as RawMessage;
		if (typeof m.timestamp !== "number") continue;
		const table = m.role === "assistant" ? assistantByTimestamp : m.role === "user" ? userByTimestamp : null;
		if (!table) continue;
		const queue = table.get(m.timestamp);
		if (queue) queue.push(e.id);
		else table.set(m.timestamp, [e.id]);
	}
	for (const message of messages) {
		// 无正文的拆分消息（同 turn 正文后的工具组）不参与配对：无 fork 按钮不消费 entry 队列，
		// 避免挤占后续正文消息的 entryId（同 ms timestamp 碰撞时）
		if (message.role === "assistant") {
			// Empty failed rounds still need their authoritative entry for retry after reconnect.
			if (!message.text && message.stopReason !== "error") continue;
			const id = assistantByTimestamp.get(message.timestamp)?.shift();
			if (id && !message.entryId) message.entryId = id;
			continue;
		}
		if (message.role === "user" && !message.goalSubmissionId) {
			const id = userByTimestamp.get(message.timestamp)?.shift();
			if (id && !message.entryId) message.entryId = id;
		}
	}
}
