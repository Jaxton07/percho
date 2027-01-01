import { REMOTE_DAILY_UNAVAILABLE } from "@percho/shared";
import { getExecutionApi } from "../environment-api";
import { isRetiredRemoteDailyCwd } from "../lib/daily";
import { canRetryError } from "../lib/error-retry";
import { errText } from "../lib/error-text";
import { useSessionsStore } from "./sessions";
import { pushToast } from "./toasts";
import { useTranscriptStore } from "./transcript";

/** 同步读取并占位，避免双击/多个卡片实例在 React 下一次渲染前重复发 IPC。 */
export async function retryFailedTurn(sessionId: string, cardId: string): Promise<void> {
	const store = useTranscriptStore.getState();
	const entry = store.bySession[sessionId];
	if (!canRetryError(entry, cardId)) return;
	const card = entry?.messages.find((message) => message.id === cardId);
	if (card?.kind !== "error" || !card.error.retryTarget) return;
	const cwd = useSessionsStore.getState().sessions.find((meta) => meta.sessionId === sessionId)?.cwd;
	if (isRetiredRemoteDailyCwd(cwd)) {
		pushToast("warning", "toast.retryFailed", REMOTE_DAILY_UNAVAILABLE);
		return;
	}
	store.beginErrorRetry(sessionId, card);
	try {
		await getExecutionApi(sessionId).retryLastFailedTurn({ sessionId, ref: card.error.retryTarget });
	} catch (error) {
		// 只有仍属于本次预留且未开始新 run 的失败才可回滚。
		useTranscriptStore.getState().rollbackErrorRetry(sessionId, card);
		pushToast("warning", "toast.retryFailed", errText(error));
	}
}
