import type { PendingMessage } from "@percho/shared";
import { getExecutionApi } from "../environment-api";
import { useTranscriptStore } from "../stores/transcript";

/**
 * 逐条操作的前端收口：调用执行端、把结果写回待发送列表、维护对话区的“引导中”气泡。
 * 失败原样抛出——气泡那侧转成 toast，输入框那侧走内联错误条。
 */

/** 引导：这条从排队提前到“当前步骤结束后生效”，排队区收起、对话区出现气泡。 */
export async function steerPendingMessage(sessionId: string, item: PendingMessage): Promise<void> {
	const result = await getExecutionApi(sessionId).queueAction({
		sessionId,
		itemId: item.id,
		action: "steer",
	});
	// 气泡与列表同源：写回列表后由 sync 补上“引导中”气泡，不另存一份 UI 状态
	useTranscriptStore.getState().setPendingMessages(sessionId, result.pendingMessages);
}

/** 撤回引导：回到排队状态（原来的相对位置由后端保持），气泡随之移除。 */
export async function withdrawPendingMessage(sessionId: string, itemId: string): Promise<void> {
	const result = await getExecutionApi(sessionId).queueAction({
		sessionId,
		itemId,
		action: "unsteer",
	});
	useTranscriptStore.getState().setPendingMessages(sessionId, result.pendingMessages);
	useTranscriptStore.getState().removeSteeringUser(sessionId, itemId);
}
