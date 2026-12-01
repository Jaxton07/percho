import type { InlineExtension } from "@earendil-works/pi-coding-agent";
import { convertToLlm, serializeConversation } from "@earendil-works/pi-coding-agent";
import { createLogger } from "../../log";
import type { CompactionGuardObservation, GuardMessage } from "./types";

const log = createLogger("compaction-guard");

/** 压缩收尾观测。摘要输入由 SDK 默认流程处理。 */
export interface CompactionGuardExtensionOptions {
	reporter?: (sessionId: string, observation: CompactionGuardObservation) => void;
}

export function sdkSerializer(): (messages: GuardMessage[]) => string {
	return (messages) => serializeConversation(convertToLlm(messages as never));
}

export function makeCompactionGuardExtension(options: CompactionGuardExtensionOptions): InlineExtension {
	return {
		name: "compaction-guard",
		factory: (pi) => {
			let currentSessionId = "";
			const sessionIdOf = (ctx: { sessionManager: { getSessionId(): string } }): string => {
				currentSessionId = ctx.sessionManager.getSessionId();
				return currentSessionId;
			};
			const report = (observation: CompactionGuardObservation): void => {
				logObservation(currentSessionId, observation);
				options.reporter?.(currentSessionId, observation);
			};
			pi.on("session_compact", (event, ctx) => {
				try {
					sessionIdOf(ctx);
					report({
						phase: "settled",
						source: "sdk",
						reason: event.reason,
						outcome: "ok",
						tokensBefore: event.compactionEntry.tokensBefore,
					});
				} catch (error) {
					log.error("压缩收尾观测失败", { error: messageOf(error) });
				}
			});
			pi.on("session_compact_failed", (event, ctx) => {
				try {
					sessionIdOf(ctx);
					report({
						phase: "settled",
						source: "sdk",
						reason: event.reason,
						outcome: event.aborted ? "aborted" : "failed",
						detail: event.errorMessage,
					});
				} catch (error) {
					log.error("压缩失败观测异常", { error: messageOf(error) });
				}
			});
		},
	};
}

/** 短 id 只为人肉 grep：uuidv7 的时间前缀在同一次运行内相同，**取尾部**才有区分度 */
const shortId = (sessionId: string): string => (sessionId.length > 8 ? sessionId.slice(-8) : sessionId);

function messageOf(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

/** log 通道（trace_custom 由 reporter 另写；两处都带 sessionId 便于 grep 单会话） */
function logObservation(sessionId: string, observation: CompactionGuardObservation): void {
	log.info("compaction_guard", { sessionId: shortId(sessionId), ...observation });
}
