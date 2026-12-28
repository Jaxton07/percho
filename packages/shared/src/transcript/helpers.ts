import { type DisplayImage, displayImagesFromDetails } from "../display-image";
import type { ActivityEntry, StreamingState, SubagentRunUi } from "./types";

/** reducer 内部共用工具：本地 id 生成、事件载荷解析、流式容器构造 */

export function parseToolArgs(args: string): Record<string, unknown> | null {
	try {
		const v: unknown = JSON.parse(args);
		return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
	} catch {
		return null;
	}
}

let nextMessageId = 0;
export function newMessageId(): string {
	return `m${nextMessageId++}`;
}

let nextToolKey = 0;
export function newToolKey(): string {
	return `t${nextToolKey++}`;
}

let nextSubagentKey = 0;
export function newSubagentKey(): string {
	return `s${nextSubagentKey++}`;
}

export function emptyStreaming(): StreamingState {
	return {
		id: newMessageId(),
		text: "",
		thinking: "",
		tools: [],
		pendingImages: [],
		subagentRuns: [],
		subagentByToolCallId: {},
		activeToolIndex: -1,
		toolByContentIndex: {},
		rawToolOutputs: {},
		activity: [],
		textBlockIndex: null,
	};
}

/** Keep results on their root tool's side of the existing first-body anchor. */
export function splitStreamingResults(streaming: StreamingState, textBlockIndex = streaming.textBlockIndex) {
	const beforeBody = (result: { blockIndex?: number }) =>
		textBlockIndex == null || (result.blockIndex != null && result.blockIndex < textBlockIndex);
	const runs: Array<{ run: SubagentRunUi; blockIndex?: number; callOrder: number }> =
		streaming.subagentRuns.map((run) => ({ run, callOrder: 0 }));
	for (const placement of Object.values(streaming.subagentByToolCallId)) {
		for (let index = placement.start; index < placement.start + placement.count; index++) {
			const item = runs[index];
			if (item) {
				item.blockIndex = placement.blockIndex;
				item.callOrder = placement.callOrder ?? 0;
			}
		}
	}
	runs.sort(
		(a, b) =>
			(a.blockIndex ?? Number.MAX_SAFE_INTEGER) - (b.blockIndex ?? Number.MAX_SAFE_INTEGER) ||
			(a.callOrder ?? 0) - (b.callOrder ?? 0),
	);
	return {
		beforeRuns: runs.filter(beforeBody).map((item) => item.run),
		afterRuns: runs.filter((r) => !beforeBody(r)).map((item) => item.run),
		beforeImages: streaming.pendingImages.filter(beforeBody),
		afterImages: streaming.pendingImages.filter((i) => !beforeBody(i)),
	};
}

export function parseArgs(raw: unknown): string {
	if (typeof raw !== "string") return JSON.stringify(raw ?? {});
	try {
		const parsed = JSON.parse(raw);
		return JSON.stringify(parsed, null, 0);
	} catch {
		return raw;
	}
}

/** 增量消息里按 contentIndex 找工具名（向后扫描最近的 toolCall 块） */
export function toolNameFromPartial(partial: unknown, contentIndex: number): string {
	const content = (partial as { content?: Array<{ type?: string; name?: string }> } | undefined)?.content;
	const block = content?.[contentIndex];
	if (block?.type === "toolCall" && block.name) return block.name;
	for (let i = contentIndex - 1; i >= 0; i--) {
		const prev = content?.[i];
		if (prev?.type === "toolCall" && prev.name) return prev.name;
	}
	return "tool";
}

/** thinking 按 content block 累积；同一块原地更新，首次到达按顺序追加。 */
export function updateThinkingActivity(
	activity: ActivityEntry[],
	contentIndex: number,
	append: (text: string) => string,
): ActivityEntry[] {
	const id = `h${contentIndex}`;
	const existing = activity.find((entry) => entry.id === id);
	if (!existing) return [...activity, { id, kind: "thinking", text: append("") }];
	return activity.map((entry) =>
		entry.id === id && entry.kind === "thinking" ? { ...entry, text: append(entry.text) } : entry,
	);
}

export function updateToolActivity(
	activity: ActivityEntry[],
	contentIndex: number,
	append: (args: string) => string,
): ActivityEntry[] {
	const id = `c${contentIndex}`;
	return activity.map((entry) =>
		entry.id === id && entry.kind === "tool" ? { ...entry, args: append(entry.args) } : entry,
	);
}

export function findLastIndex<T>(arr: readonly T[], predicate: (item: T) => boolean): number {
	for (let i = arr.length - 1; i >= 0; i--) {
		const item = arr[i];
		if (item && predicate(item)) return i;
	}
	return -1;
}

/** 工具执行增量（partialResult）里的输出文本：string 直取，对象取 output/text 字段 */
export function extractExecutionDelta(partialResult: unknown): string | null {
	if (partialResult == null) return null;
	if (typeof partialResult === "string") return partialResult;
	const partial = partialResult as Record<string, unknown>;
	const output = partial.output;
	if (typeof output === "string" && output.length > 0) return output;
	const text = partial.text;
	if (typeof text === "string" && text.length > 0) return text;
	return null;
}

/** show_image 工具结果 → 待发图片（兼容旧单图 details.image；结构不符返回 null） */
export function extractShowImage(result: unknown): { images: DisplayImage[]; paths: string[] } | null {
	return displayImagesFromDetails((result as { details?: unknown } | null | undefined)?.details);
}

/** edit 工具结果 → unified patch（details.patch 由 SDK edit-diff 产出；结构不符/非字符串返回 null） */
export function extractEditPatch(result: unknown): string | null {
	const details = (result as { details?: unknown } | null | undefined)?.details;
	const patch = (details as { patch?: unknown } | undefined)?.patch;
	return typeof patch === "string" && patch.length > 0 ? patch : null;
}
