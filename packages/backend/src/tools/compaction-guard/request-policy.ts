import type { CompactionRequestPolicy } from "@earendil-works/pi-coding-agent";
import { normalizeComposerMessage } from "../../session/composer-input";
import { readCompactionGuardConfig } from "./config";
import { decideRequestCompaction } from "./request-trigger";
import type { CompactionGuardConfig } from "./types";

/** 主会话提前压缩策略。不改写 SDK 设置，也不拥有执行队列。 */
export function createCompactionRequestPolicy(
	agentDir: string,
	getConfig: () => CompactionGuardConfig = () => readCompactionGuardConfig(agentDir),
): CompactionRequestPolicy {
	return {
		enabled: () => getConfig().enabled,
		evaluate: ({ tokens, contextWindow, settings }) =>
			decideRequestCompaction({
				tokens,
				contextWindow,
				reserveTokens: settings.reserveTokens,
				thresholdPct: getConfig().thresholdPct,
			}),
		normalizeMessage: normalizeComposerMessage,
	};
}
