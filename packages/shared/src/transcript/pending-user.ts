import type { ComposerDocument } from "../composer-document";
import type { ImageInput } from "../session";
import { newMessageId } from "./helpers";
import type { SessionTranscriptState, UIMessage } from "./types";

/**
 * 乐观用户消息：发送瞬间本地插一条同样的气泡，权威 `message_start(user)` 到达时**原位认领**
 * （认领在 reducer 的 message_start 分支：末尾待确认用户消息按发送顺序替换，而非追加）。
 *
 * 为什么需要它：带图发送时 SDK 会在**构造用户消息之前**对附件做归一化缩放
 * （Photon WASM，全屏截图 ~0.8–1.1s/张，见 PITFALLS「附件图片延迟」），而渲染端 `sendNow`
 * 一进来就清空了输入框的图片托盘 —— 那段时间对话区里什么都没有，观感就是「明明发出去了却半天不出现」。
 *
 * 只在**空闲发送**时插入：运行中发送走 SDK 队列，QueueBar 已经在显示排队行，再插气泡会重复。
 * 请求前暂停可能尚未发布用户消息，人工恢复再发送时会有多个 pending，须先进先出认领。
 * 纯 UI 态：不入历史、不入 trace、不写盘；会话切换会因 loadHistory 整体替换而自然消失。
 */
export function appendOptimisticUserMessage(
	state: SessionTranscriptState,
	input: { text: string; images: ImageInput[]; document?: ComposerDocument },
): { state: SessionTranscriptState; id: string } {
	const id = newMessageId();
	const message: UIMessage = {
		kind: "user",
		id,
		text: input.text,
		document: input.document,
		images: input.images,
		timestamp: Date.now(),
		pending: true,
	};
	return { state: { ...state, messages: [...state.messages, message] }, id };
}

/** 撤回乐观气泡（prompt 调用抛错时用；认领过的（已清 pending）不会被删） */
export function removeOptimisticUserMessage(
	state: SessionTranscriptState,
	id: string,
): SessionTranscriptState {
	const index = state.messages.findIndex((m) => m.id === id && m.kind === "user" && m.pending === true);
	if (index === -1) return state;
	return { ...state, messages: [...state.messages.slice(0, index), ...state.messages.slice(index + 1)] };
}

/** 撤回引导或队列被清空时移除对应气泡（只动仍是 pending 的引导气泡）。 */
export function removeSteeringUserMessage<T extends SessionTranscriptState>(state: T, itemId: string): T {
	const index = state.messages.findIndex(
		(message) => message.kind === "user" && message.pending === true && message.steering?.itemId === itemId,
	);
	if (index === -1) return state;
	return { ...state, messages: [...state.messages.slice(0, index), ...state.messages.slice(index + 1)] };
}

/**
 * 让“引导中”气泡与待发送列表对齐：
 * - 列表里有、对话区没有 → 补上来（切回会话 / 重载 / 别的窗口引导时都靠这条重建）
 * - 列表里没有、对话区还挂着 → 收掉（已投递或被清空）
 * 同一条消息只呈现一次：气泡与列表项按 `itemId` 一对一。
 */
export function syncSteeringUserMessages<T extends SessionTranscriptState>(state: T): T {
	const steering = state.pendingMessages.filter((item) => item.kind === "steer");
	const alive = new Set(steering.map((item) => item.id));
	const present = new Set(
		state.messages.flatMap((message) =>
			message.kind === "user" && message.pending === true && message.steering
				? [message.steering.itemId]
				: [],
		),
	);
	const kept = state.messages.filter(
		(message) =>
			!(
				message.kind === "user" &&
				message.pending === true &&
				message.steering &&
				!alive.has(message.steering.itemId)
			),
	);
	const added = steering
		.filter((item) => !present.has(item.id))
		.map(
			(item): UIMessage => ({
				kind: "user",
				id: `steer:${item.id}`,
				text: item.text,
				document: item.document,
				images: item.images,
				timestamp: Date.now(),
				pending: true,
				steering: { itemId: item.id },
			}),
		);
	if (kept.length === state.messages.length && added.length === 0) return state;
	return { ...state, messages: [...kept, ...added] };
}
