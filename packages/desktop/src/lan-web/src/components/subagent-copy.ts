import type { SubagentRunUi } from "@percho/shared";
import { t } from "../i18n";

const cn = !navigator.language || navigator.language.toLowerCase().startsWith("zh");
export const subagentCopy = cn
	? {
			back: "返回父会话",
			readonly: "子代理会话为只读检视，不可继续对话",
			failed: "暂时无法读取子代理会话，请重试。",
			missing: "这个子代理会话已不可读取。",
			opening: "正在读取子代理会话…",
			worker: "子代理",
		}
	: {
			back: "Back to parent conversation",
			readonly: "Subagent sessions are read-only and cannot be continued",
			failed: "Could not read this subagent session. Try again.",
			missing: "This subagent session is no longer accessible.",
			opening: "Opening subagent session…",
			worker: "Worker",
		};

export function subagentStatus(status: SubagentRunUi["status"]) {
	return t(
		(
			{
				running: "subagent.running",
				waiting: "subagent.waiting",
				retrying: "subagent.retrying",
				starting: "subagent.starting",
				cancelling: "subagent.cancelling",
				interrupted: "subagent.interrupted",
				queued: "subagent.queued",
				aborted: "subagent.aborted",
				error: "subagent.failed",
				done: "subagent.done",
			} as const
		)[status],
	);
}
