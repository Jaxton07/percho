import type { PendingMessage } from "@percho/shared";
import { getExecutionApi } from "../environment-api";

/**
 * 逐条操作的前端入口。结果不在这里写回：后端改完队列会广播待发送列表，
 * 列表与“引导中”气泡都由事件对齐（客户端再写一次会盖掉更新的事件）。
 * 失败原样抛出——气泡那侧转成 toast，输入框那侧走内联错误条。
 */

/** 引导：这条从排队提前到“当前步骤结束后生效”，排队区收起、对话区出现气泡。 */
export async function steerPendingMessage(sessionId: string, item: PendingMessage): Promise<void> {
	await getExecutionApi(sessionId).queueAction({ sessionId, itemId: item.id, action: "steer" });
}

/** 撤回引导：回到排队状态（原来的相对位置由后端保持），气泡随之移除。 */
export async function withdrawPendingMessage(sessionId: string, itemId: string): Promise<void> {
	await getExecutionApi(sessionId).queueAction({ sessionId, itemId, action: "unsteer" });
}
