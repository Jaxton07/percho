import { readLegacyCompactionPause, type SessionBaseline, syncSteeringUserMessages } from "@percho/shared";
import { measureRendererSwitch } from "../lib/session-switch-probe";
import { sessionDetailKeys } from "../lib/session-view-keys";
import { finishSessionBaseline } from "./session-event-boundary";
import { useSessionViewStore } from "./session-view";
import { preserveErrorRetry, useTranscriptStore, withoutCompletion } from "./transcript";

/** 历史和进行中轮次一同替换，之后按sequence重放读取期间的增量。 */
export function installSessionBaseline(
	sessionId: string,
	token: number,
	baseline: SessionBaseline,
	land?: () => void,
): boolean {
	return finishSessionBaseline(sessionId, token, baseline.sequence, () => {
		const end = measureRendererSwitch("historyInstall");
		const previous = useTranscriptStore.getState().bySession[sessionId];
		useSessionViewStore.getState().ensure(sessionId);
		useSessionViewStore.getState().prune(sessionId, sessionDetailKeys(baseline.transcript, sessionId));
		const goal = baseline.goal !== undefined ? baseline.goal : (baseline.transcript.goal ?? null);
		useTranscriptStore.setState((state) => ({
			unloadedCompletions: withoutCompletion(state.unloadedCompletions, sessionId),
			bySession: {
				...state.bySession,
				[sessionId]: preserveErrorRetry(
					previous,
					syncSteeringUserMessages({
						...baseline.transcript,
						goal,
						unseenCompletion:
							!baseline.transcript.agentActive &&
							goal?.status !== "active" &&
							(!!previous?.unseenCompletion || state.unloadedCompletions.has(sessionId)),
						compactionPause: readLegacyCompactionPause(baseline.transcript.compactionPause),
						channelWakePause:
							baseline.channelWakePause !== undefined
								? baseline.channelWakePause
								: (baseline.transcript.channelWakePause ?? null),
						// A snapshot start belongs to the server clock, not a live start observed here.
						streaming: baseline.transcript.streaming
							? {
									...baseline.transcript.streaming,
									tools: baseline.transcript.streaming.tools.map((tool) => ({
										...tool,
										startedAt: undefined,
									})),
								}
							: null,
						baselineRevision: (previous?.baselineRevision ?? 0) + 1,
						baselineToken: token,
						phase: previous?.pendingPermissions.length ? "awaiting_permission" : baseline.transcript.phase,
						pendingPermissions: previous?.pendingPermissions ?? [],
						pendingDialogs: previous?.pendingDialogs ?? [],
					}),
				),
			},
		}));
		land?.();
		end();
	});
}
