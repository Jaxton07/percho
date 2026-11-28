import {
	composerDocumentText,
	LAN_IMAGE_PLACEHOLDER,
	REDUCED_EVENT_TYPES,
	readComposerDocument,
	type SessionEvent,
	type SessionMessage,
} from "@percho/shared";

/**
 * LAN 白名单投影（spec §5.5）：剥除手机端不需要且敏感的字段——
 * base64 图片（保数量占位）、sourceText（桌面撤回匹配用）、本地路径
 * （subagent sessionFile/artifactsDir、mutex extensionPath、show_image paths）。
 * 纯函数；事件帧 stripping 后无残余语义（或非白名单类型）返回 null 丢弃。
 */

const PLACEHOLDER_IMAGE = { data: LAN_IMAGE_PLACEHOLDER, mimeType: "image/x-lan-stripped" };

/**
 * LAN 事件白名单 = shared reducer 处理集（REDUCED_EVENT_TYPES 单一事实源）减去 LAN 不需要的：
 * - auto_retry_*：GUI 重试提示是桌面增值信息，LAN 视图不消费
 * - stream_guard_tripped：GUI-only 合成事件（LAN 端 agent_end 已表达「回复终止」）
 * - channel_wake_pause：桌面控制诊断，可能包含本机加载失败路径，不向 LAN 转发
 */
const LAN_EXCLUDED_EVENT_TYPES = new Set([
	"auto_retry_start",
	"auto_retry_end",
	"stream_guard_tripped",
	"channel_wake_pause",
]);
const FORWARDABLE_EVENTS = new Set<string>(
	REDUCED_EVENT_TYPES.filter((type) => !LAN_EXCLUDED_EVENT_TYPES.has(type)),
);

function placeholderImages(images: unknown): { data: string; mimeType: string }[] {
	if (!Array.isArray(images)) return [];
	return images.map(() => ({ ...PLACEHOLDER_IMAGE }));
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
	if ("chart" in d) {
		out = { ...d };
		delete out.chart;
	}
	if (Array.isArray(d.images)) set("images", placeholderImages(d.images));
	if (typeof d.image === "string") set("image", LAN_IMAGE_PLACEHOLDER);
	if (d.image && typeof d.image === "object") set("image", { ...PLACEHOLDER_IMAGE });
	if (Array.isArray(d.paths)) set("paths", []);
	if (typeof d.path === "string") set("path", "");
	if (Array.isArray(d.results)) {
		set(
			"results",
			d.results.map((run: unknown) => {
				if (!run || typeof run !== "object") return run;
				const { sessionFile: _sf, artifactsDir: _ad, ...rest } = run as Record<string, unknown>;
				return rest;
			}),
		);
	}
	return out ?? details;
}

/** content 块数组中的 image 块替换为占位（保数量），其余原样。 */
function sanitizeContentBlocks(content: unknown): unknown {
	if (!Array.isArray(content)) return content;
	return content.map((block: unknown) => {
		if (block && typeof block === "object" && (block as { type?: string }).type === "image") {
			return { type: "image", ...PLACEHOLDER_IMAGE };
		}
		return block;
	});
}

/** pi AgentMessage（user/assistant/toolResult/custom）递归 sanitize；非对象原样返回。 */
function sanitizeAgentMessage(message: unknown): unknown {
	if (!message || typeof message !== "object") return message;
	const m = message as Record<string, unknown>;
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
		set("content", sanitizeContentBlocks(out?.content ?? m.content));
	if (m.details) set("details", sanitizeDetails(m.details));
	return out ?? message;
}

/** 历史消息 sanitize（snapshot transcripts 用）。 */
export function sanitizeSessionMessage(message: SessionMessage): SessionMessage {
	const { entryId: _entry, historyId: _history, ...display } = message;
	message = display;
	if (message.role === "user") {
		const { sourceText: _st, document: _doc, ...rest } = message;
		return { ...rest, images: placeholderImages(message.images) };
	}
	if (message.role === "assistant") {
		const { sourceText: _st, ...rest } = message;
		return {
			...rest,
			tools: rest.tools.map(({ chart: _chart, ...tool }) => tool),
			images: placeholderImages(message.images),
		};
	}
	if (message.role === "channel-wakeup") return message;
	if (message.role === "compaction") {
		// 压缩分割线回放：摘要本是模型产出文本（实时事件也原样转发），无本地路径/图片可剥
		return message;
	}
	if (message.role === "image") {
		// show_image 历史：占位保留（客户端显示图片占位），本地路径剥除
		const { ownerSessionId: _owner, ...rest } = message;
		return { ...rest, images: placeholderImages(message.images), paths: [] };
	}
	// subagent 结果消息：剥本地路径
	return {
		...message,
		runs: message.runs.map((run) => {
			const { sessionFile: _sf, artifactsDir: _ad, ...rest } = run;
			return rest;
		}),
	};
}

/** SSE event 帧 sanitize；返回 null = 丢弃该帧（非白名单类型）。 */
export function sanitizeSessionEvent(event: SessionEvent): SessionEvent | null {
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
		return { ...event, message: sanitizeAgentMessage(event.message) as typeof event.message };
	}
	if (event.type === "turn_end") {
		return {
			...event,
			message: sanitizeAgentMessage(event.message) as typeof event.message,
			toolResults: event.toolResults.map(
				(result) => sanitizeAgentMessage(result) as (typeof event.toolResults)[number],
			),
		};
	}
	if (event.type === "agent_end") {
		return {
			...event,
			messages: event.messages.map(
				(message) => sanitizeAgentMessage(message) as (typeof event.messages)[number],
			),
		};
	}
	if (event.type === "tool_execution_end") {
		// result 为工具结果对象（{content, details}）：图片/路径在 details 内
		const result = sanitizeAgentMessage(event.result);
		return result === event.result ? event : { ...event, result };
	}
	if (event.type === "tool_execution_update") {
		const partialResult = sanitizeAgentMessage(event.partialResult);
		return partialResult === event.partialResult ? event : { ...event, partialResult };
	}
	return event;
}
