import type { SessionManager } from "@earendil-works/pi-coding-agent";
import {
	deriveTurnChanges,
	messagesToUIMessages,
	type SessionToolCall,
	type SubagentRunSummary,
} from "@percho/shared";
import { toBranchSessionMessages } from "../../session/messages";

// SDK cancellation can leave a call without a result, or append "Command aborted"
// to a partial result. Only trust that marker for a command active at cancellation.
function commandOutcome(tool: SessionToolCall, interrupted?: ReadonlySet<string>) {
	if (
		interrupted?.has(tool.id) &&
		(tool.missingResult || (tool.isError && /(?:^|\n\n)Command aborted$/.test(tool.output)))
	)
		return "interrupted";
	if (tool.missingResult) return "unknown";
	return tool.isError ? "failed" : "succeeded";
}

export function summarizeSubagentRun(
	manager: Pick<SessionManager, "getBranch">,
	durationMs: number,
	interrupted?: ReadonlySet<string>,
): SubagentRunSummary {
	const summary: SubagentRunSummary = { changedFiles: [], commands: [], failedCommands: 0, durationMs };
	try {
		const history = toBranchSessionMessages(manager.getBranch());
		const commands: SubagentRunSummary["commands"] = [];
		for (const message of history) {
			if (message.role !== "assistant") continue;
			for (const tool of message.tools) {
				if (tool.name !== "bash") continue;
				const { command } = JSON.parse(tool.args) as { command?: unknown };
				if (typeof command !== "string") continue;
				const outcome = commandOutcome(tool, interrupted);
				commands.push({ command, isError: outcome === "failed", outcome });
			}
			// A proposed write with no receipt is not an observed file change.
			message.tools = message.tools.filter((tool) => !tool.missingResult);
		}
		const messages = messagesToUIMessages(history);
		const files = new Map<string, SubagentRunSummary["changedFiles"][number]>();
		for (const turn of deriveTurnChanges(messages)) {
			for (const file of turn.files) {
				const previous = files.get(file.path);
				files.set(file.path, {
					path: file.path,
					added: (previous?.added ?? 0) + file.added,
					removed: (previous?.removed ?? 0) + file.removed,
				});
			}
		}
		return {
			changedFiles: [...files.values()],
			commands,
			failedCommands: commands.filter((c) => c.isError).length,
			durationMs,
		};
	} catch {
		// 事实派生不得改变任务状态；损坏或无法解析的分支回落空事实。
		return summary;
	}
}
