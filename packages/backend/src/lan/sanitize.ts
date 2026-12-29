import {
	composerDocumentText,
	displayImagesFromDetails,
	type ImageInput,
	isImageInput,
	LAN_IMAGE_PLACEHOLDER,
	type LanSessionGoal,
	REDUCED_EVENT_TYPES,
	readComposerDocument,
	type SessionEvent,
	type SessionGoal,
	type SessionMessage,
	SUBAGENT_REPORT_CUSTOM_TYPE,
} from "@percho/shared";
import { GOAL_CONTINUATION, GOAL_RECORD } from "../session/goal-record";
import { hasSavedResultRead } from "../session/legacy-tool-results";

/**
 * LAN 白名单投影（spec §5.5）：剥除手机端不需要且敏感的字段——
 * 原始图片和媒体引用（只保留 LAN 标记或占位）、sourceText（桌面撤回匹配用）、本地路径
 * （subagent sessionFile/artifactsDir、mutex extensionPath、show_image paths）。
 * 纯函数；事件帧 stripping 后无残余语义（或非白名单类型）返回 null 丢弃。
 */

/** Whitelist only. Text is the user's submission, not model-produced clarification or diagnostic output. */
export function sanitizeGoal(
	goal: SessionGoal | null | undefined,
	canControl: boolean,
): LanSessionGoal | null {
	if (!goal?.id || !Number.isFinite(goal.elapsedMs)) return null;
	const { id, status, elapsedMs, phase, runningSince, text } = goal;
	if (status !== "active" && status !== "paused" && status !== "blocked") return null;
	const view: LanSessionGoal = { id, status, elapsedMs: Math.max(0, elapsedMs), canControl };
	if (typeof text === "string" && text.trim()) view.text = text;
	if (status === "active") {
		if (
			phase === "working" ||
			phase === "reviewing" ||
			phase === "waiting" ||
			phase === "approval" ||
			phase === "question"
		)
			view.phase = phase;
		if (
			phase !== "approval" &&
			phase !== "question" &&
			runningSince !== undefined &&
			Number.isFinite(runningSince) &&
			runningSince > 0 &&
			runningSince <= Date.now()
		)
			view.runningSince = runningSince;
	}
	return view;
}

const PLACEHOLDER_IMAGE = { data: LAN_IMAGE_PLACEHOLDER, mimeType: "image/x-lan-stripped" };

export type LanImageKind = "attachment" | "shown";
type ImageProjection = (kind: LanImageKind, value: unknown) => ImageInput | undefined;

export function lanImageKind(message: SessionMessage): LanImageKind | undefined {
	return message.role === "user" ? "attachment" : message.role === "image" ? "shown" : undefined;
}

function projectImages(images: unknown, kind?: LanImageKind, project?: ImageProjection): ImageInput[] {
	if (!Array.isArray(images)) return [];
	return images.map((image: unknown) => (kind && project?.(kind, image)) || { ...PLACEHOLDER_IMAGE });
}

/**
 * LAN 事件白名单 = shared reducer 处理集（REDUCED_EVENT_TYPES 单一事实源）减去 LAN 不需要的：
 * - auto_retry_*：GUI 重试提示是桌面增值信息，LAN 视图不消费
 * - stream_guard_tripped：GUI-only 合成事件（LAN 端 agent_end 已表达「回复终止」）
 * - channel_wake_pause / goal_update / subagent_report_pending：桌面控制与提醒状态不转发；goal_update 只单独投影用户提交
 *
 * pending_messages 转发但脱敏：手机端用它算“有排队”角标，附件换成占位、文档剥掉。
 */
const LAN_EXCLUDED_EVENT_TYPES = new Set([
	"auto_retry_start",
	"auto_retry_end",
	"stream_guard_tripped",
	"channel_wake_pause",
	"goal_update",
	"subagent_report_pending",
]);
const FORWARDABLE_EVENTS = new Set<string>(
	REDUCED_EVENT_TYPES.filter((type) => !LAN_EXCLUDED_EVENT_TYPES.has(type)),
);

function publicSubagentRun<T extends object>(run: T) {
	const {
		sessionFile: _file,
		artifactsDir: _dir,
		artifactPaths: _paths,
		parentSessionId: _parent,
		report: _report,
		error: _error,
		toolRestrictions: _policy,
		reportSource: _source,
		activity: _activity,
		summary: _summary,
		childSessionId: _child,
		...rest
	} = run as T & {
		sessionFile?: unknown;
		artifactsDir?: unknown;
		artifactPaths?: unknown;
		parentSessionId?: unknown;
		report?: unknown;
		error?: unknown;
		toolRestrictions?: unknown;
		reportSource?: unknown;
		activity?: unknown;
		summary?: unknown;
		childSessionId?: unknown;
	};
	return rest;
}

/** 剥离 details 中的图片与本地路径（show_image 的 images/paths、subagent 的 sessionFile/artifactsDir）。 */
function sanitizeDetails(details: unknown): unknown {
	if (!details || typeof details !== "object") return details;
	const d = details as Record<string, unknown>;
	let out: Record<string, unknown> | null = null;
	const set = (key: string, value: unknown) => {
		if (!out) out = { ...d };
		out[key] = value;
	};
	if ("chart" in d || "perchoReadAudio" in d || "perchoReadAudios" in d) {
		out = { ...d };
		delete out.chart;
		delete out.perchoReadAudio;
		delete out.perchoReadAudios;
	}
	if (Array.isArray(d.images)) set("images", projectImages(d.images));
	if (typeof d.image === "string") set("image", LAN_IMAGE_PLACEHOLDER);
	if (d.image && typeof d.image === "object") set("image", { ...PLACEHOLDER_IMAGE });
	if (Array.isArray(d.paths)) set("paths", []);
	if (typeof d.path === "string") set("path", "");
	if (Array.isArray(d.results)) {
		set(
			"results",
			d.results.map((run: unknown) => {
				if (!run || typeof run !== "object") return run;
				return publicSubagentRun(run);
			}),
		);
	}
	for (const field of ["runs", "completed", "pending"]) {
		const runs = d[field];
		if (Array.isArray(runs))
			set(
				field,
				runs.map((run) => (run && typeof run === "object" ? publicSubagentRun(run) : run)),
			);
	}
	return out ?? details;
}

const SUBAGENT_CONTROLS = new Set(["subagent_status", "subagent_cancel", "subagent_wait"]);

/** These controls serialize their structured runs into model text too. Legacy plain errors stay readable. */
function publicControlText(text: string): string {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		return text;
	}
	return Array.isArray(value)
		? JSON.stringify(value.map((run) => (run && typeof run === "object" ? publicSubagentRun(run) : run)))
		: value && typeof value === "object"
			? JSON.stringify(sanitizeDetails(value))
			: text;
}

/** content 块数组中的 image 块替换为占位（保数量），其余原样。 */
function sanitizeContentBlocks(content: unknown, project?: ImageProjection): unknown {
	if (!Array.isArray(content)) return content;
	return content.map((block: unknown) => {
		if (
			block &&
			typeof block === "object" &&
			(block as { type?: string; name?: string }).type === "toolCall" &&
			["tool_result_read", "show_image"].includes((block as { name?: string }).name ?? "")
		)
			return { ...block, arguments: {} };
		if (block && typeof block === "object" && (block as { type?: string }).type === "image") {
			const stripped = isImageInput(block) ? project?.("attachment", block) : undefined;
			return { type: "image", ...(stripped ?? PLACEHOLDER_IMAGE) };
		}
		return block;
	});
}

function isGoalControlMessage(message: unknown): boolean {
	if (!message || typeof message !== "object") return false;
	const { role, customType } = message as { role?: unknown; customType?: unknown };
	return role === "custom" && (customType === GOAL_RECORD || customType === GOAL_CONTINUATION);
}

/** pi AgentMessage（user/assistant/toolResult/custom）递归 sanitize；非对象原样返回。 */
function sanitizeAgentMessage(message: unknown, toolName?: string, project?: ImageProjection): unknown {
	if (!message || typeof message !== "object") return message;
	const m = message as Record<string, unknown>;
	if (m.role === "custom" && m.customType === SUBAGENT_REPORT_CUSTOM_TYPE)
		return {
			role: "custom",
			customType: SUBAGENT_REPORT_CUSTOM_TYPE,
			content: [],
			display: false,
			timestamp: m.timestamp,
		};
	if ((toolName ?? m.toolName) === "show_image") {
		const shown = displayImagesFromDetails(m.details);
		const { content: _content, details: _details, structuredContent: _structured, ...rest } = m;
		return {
			...rest,
			content: [],
			details: shown && { images: projectImages(shown.images, "shown", project), paths: [] },
		};
	}
	let out: Record<string, unknown> | null = null;
	const set = (key: string, value: unknown) => {
		if (!out) out = { ...m };
		out[key] = value;
	};
	if (m.perchoInput !== undefined) {
		out = { ...m };
		delete out.perchoInput;
		const document = readComposerDocument(m);
		if (m.role === "user" && document) {
			out.content = [
				{ type: "text", text: composerDocumentText(document) },
				...(Array.isArray(m.content) ? m.content.filter((b) => b?.type === "image") : []),
			];
		}
	}
	if (Array.isArray(out?.content ?? m.content))
		set("content", sanitizeContentBlocks(out?.content ?? m.content, m.role === "user" ? project : undefined));
	if (m.details) set("details", sanitizeDetails(m.details));
	if (m.structuredContent !== undefined) set("structuredContent", undefined);
	const nested = m.nestedCalls as { calls?: unknown[] } | undefined;
	if (Array.isArray(nested?.calls)) {
		set("nestedCalls", {
			...nested,
			calls: nested.calls.map((call) => {
				if (!call || typeof call !== "object" || !("name" in call) || call.name !== "show_image") return call;
				return { ...call, arguments: undefined, error: undefined };
			}),
		});
	}
	// A bounded fragment may be partial JSON or another reader's output. It cannot be
	// safely redacted by parsing its text; saved-result access is full-session only.
	if (hasSavedResultRead(typeof m.toolName === "string" ? m.toolName : toolName, m.details)) {
		set("content", []);
		set("details", undefined);
		set("structuredContent", undefined);
	}
	if (
		SUBAGENT_CONTROLS.has(typeof m.toolName === "string" ? m.toolName : (toolName ?? "")) &&
		Array.isArray(m.content)
	)
		set(
			"content",
			m.content.map((block) =>
				block?.type === "text" && typeof block.text === "string"
					? { ...block, text: publicControlText(block.text) }
					: block,
			),
		);
	return out ?? message;
}

/** 净化历史消息，默认不签发图片标记。保持单参数，可直接交给 Array.map。 */
export function sanitizeSessionMessage(message: SessionMessage): SessionMessage {
	return projectLanSessionMessage(message, undefined);
}

/** 只有已核验会话来源的调用方才能传入图片投影。 */
export function projectLanSessionMessage(
	message: SessionMessage,
	project: ImageProjection | undefined,
): SessionMessage {
	const { entryId: _entry, historyId: _history, ...display } = message;
	message = display;
	if (message.role === "user") {
		const { sourceText: _st, document: _doc, ...rest } = message;
		return { ...rest, images: projectImages(message.images, lanImageKind(message), project) };
	}
	if (message.role === "assistant") {
		const { sourceText: _st, markdownImages: _snapshots, ...rest } = message;
		return {
			...rest,
			tools: rest.tools.map(
				({ chart: _chart, readAudio: _audio, askUser: _askUser, fullSessionOnly, ...tool }) =>
					fullSessionOnly || tool.name === "tool_result_read" || tool.name === "show_image"
						? { ...tool, args: "{}", output: "" }
						: SUBAGENT_CONTROLS.has(tool.name)
							? { ...tool, output: publicControlText(tool.output) }
							: tool,
			),
			images: projectImages(message.images),
		};
	}
	if (message.role === "goal-completed")
		return { role: message.role, text: message.text, timestamp: message.timestamp };
	if (message.role === "channel-wakeup") return message;
	if (message.role === "compaction") {
		// 压缩分割线回放：摘要本是模型产出文本（实时事件也原样转发），无本地路径/图片可剥
		return message;
	}
	if (message.role === "image") {
		const { ownerSessionId: _owner, ...rest } = message;
		return { ...rest, images: projectImages(message.images, lanImageKind(message), project), paths: [] };
	}
	// subagent 结果消息：剥本地路径
	return {
		...message,
		runs: message.runs.map(publicSubagentRun),
	};
}

/** SSE event 帧 sanitize；返回 null = 丢弃该帧（非白名单类型）。 */
export function sanitizeSessionEvent(
	event: SessionEvent,
	project?: ImageProjection,
	redactToolDelta?: boolean,
): SessionEvent | null {
	if (event.type === "goal_update") {
		if (!event.submission) return null;
		const { id, text, timestamp } = event.submission;
		return { type: "goal_update", goal: null, submission: { id, text, timestamp } };
	}
	if (event.type === "tool_execution_start" && ["tool_result_read", "show_image"].includes(event.toolName))
		return { ...event, args: {} };
	if (event.type === "subagent_update") return { ...event, runs: event.runs.map(publicSubagentRun) };
	if (event.type === "pending_messages")
		return {
			...event,
			pendingMessages: event.pendingMessages.map((item) => ({
				id: item.id,
				kind: item.kind,
				text: item.text,
				images: projectImages(item.images),
			})),
		};
	if (!FORWARDABLE_EVENTS.has(event.type)) return null;
	if (event.type === "subagent_mutex") {
		return { ...event, extensionPath: "" };
	}
	if (event.type === "message_end") {
		// Only assistant roots/body are needed before execution; do not duplicate tool results.
		if (event.message.role !== "assistant") return null;
		return { ...event, message: sanitizeAgentMessage(event.message) as typeof event.message };
	}
	if (event.type === "message_start" || event.type === "message_update") {
		if (isGoalControlMessage(event.message)) return null;
		const message = sanitizeAgentMessage(
			event.message,
			undefined,
			event.type === "message_start" ? project : undefined,
		) as typeof event.message;
		if (event.type === "message_update") {
			const delta = event.assistantMessageEvent;
			if (delta.type === "toolcall_delta" && redactToolDelta) return null;
			if (delta.type === "toolcall_end" && delta.toolCall.name === "show_image")
				return {
					...event,
					message,
					assistantMessageEvent: { ...delta, toolCall: { ...delta.toolCall, arguments: {} } },
				};
			if (delta.type === "toolcall_start" && delta.partial)
				return {
					...event,
					message,
					assistantMessageEvent: {
						...delta,
						partial: sanitizeAgentMessage(delta.partial) as typeof delta.partial,
					},
				};
		}
		return { ...event, message };
	}
	if (event.type === "turn_end") {
		if (isGoalControlMessage(event.message)) return null;
		const { markdownImages: _snapshots, ...publicEvent } = event;
		return {
			...publicEvent,
			message: sanitizeAgentMessage(event.message) as typeof event.message,
			toolResults: event.toolResults.map(
				(result) => sanitizeAgentMessage(result) as (typeof event.toolResults)[number],
			),
		};
	}
	if (event.type === "agent_end") {
		return {
			...event,
			messages: event.messages
				.filter((message) => !isGoalControlMessage(message))
				.map((message) => sanitizeAgentMessage(message) as (typeof event.messages)[number]),
		};
	}
	if (event.type === "tool_execution_end") {
		// result 为工具结果对象（{content, details}）：图片/路径在 details 内
		const result = sanitizeAgentMessage(
			event.result,
			event.toolName,
			event.toolName === "show_image" && !event.isError ? project : undefined,
		);
		return result === event.result ? event : { ...event, result };
	}
	if (event.type === "tool_execution_update") {
		const partialResult = sanitizeAgentMessage(event.partialResult, event.toolName);
		return partialResult === event.partialResult ? event : { ...event, partialResult };
	}
	return event;
}
