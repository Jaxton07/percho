import {
	type EnvironmentRef,
	environmentEntityRef,
	LOCAL_ENVIRONMENT,
	sameEnvironment,
} from "@percho/shared";
import { useEffect } from "react";
import { getEnvironments } from "../environment-registry";
import { useRemoteConnectionStore } from "../stores/remote-connection";
import { useSessionsStore } from "../stores/sessions";
import { useTranscriptStore } from "../stores/transcript";
import type { SessionGcEntry } from "./session-gc";
import { runEnvironmentSessionGc } from "./session-gc-run";

/**
 * 会话内存策略接线层：把 store/IPC 接到 `lib/session-gc-run.ts` 的一轮编排上
 * （判定在那边，这里只负责订阅与时序）。
 *
 * **为什么不订阅 transcript**：`bySession` 每来一个 token 就变一次，订阅它等于每个 token 白跑一轮判定。
 * 改为「挂载跑一次 + 20s 兜底 tick + 只订阅 sessions/activeSessionId」，回调里一律 `getState()` 现读
 * （tick 也保证 `idleTimeoutMs` 那条时间规则会随真实时间推进而生效）。
 *
 * 空闲热会话保留数（K=3，用户拍板）。想调体验改这里。
 */
const KEEP = 3;
/** 兜底 tick 间隔（也是「晾过 idleTimeoutMs 才卸」这条规则的最坏延迟）。
 * 20s 而非 60s：爆发期的会话变化判定会被 `freshMs` 挡住，之后只能等 tick —— 60s 时实测最坏
 * 53s 才回收；20s 让「浏览完」最多 20s 收敛，代价只是每 20s 读一次 state（可忽略）。 */
const TICK_MS = 20_000;

function availability(environment: EnvironmentRef): object | undefined {
	if (environment.kind === "local") return LOCAL_ENVIRONMENT;
	const { sessionRecovery } = useRemoteConnectionStore.getState();
	if (sessionRecovery?.state === "ready" && sameEnvironment(sessionRecovery.environment, environment))
		return sessionRecovery;
}
function unload(sessionId: string): Promise<{ closed: boolean }> {
	const { environment } = environmentEntityRef(sessionId);
	const { unloadSession } = useSessionsStore.getState();
	if (environment.kind === "local") return unloadSession(sessionId);
	const token = availability(environment);
	if (!token) return Promise.resolve({ closed: false });
	return unloadSession(sessionId, {
		isCurrent: () => availability(environment) === token,
		hasFinalReceipt: (detail) =>
			useRemoteConnectionStore
				.getState()
				.status.operations?.some(
					({ environment: owner, id, receipt }) =>
						sameEnvironment(environment, owner) &&
						detail.endsWith(`(${id})`) &&
						(receipt?.state === "succeeded" || receipt?.state === "failed" || receipt?.state === "rejected"),
				) ?? false,
	});
}

function entryOf(sessionId: string): SessionGcEntry | undefined {
	const entry = useTranscriptStore.getState().bySession[sessionId];
	if (!entry) return undefined;
	return {
		agentActive: entry.agentActive,
		subagents: entry.subagents,
		pendingPermissions: entry.pendingPermissions,
		pendingDialogs: entry.pendingDialogs,
		unseenCompletion: entry.unseenCompletion,
		compacting: entry.compacting,
		pendingMessages: entry.pendingMessages,
		messageCount: entry.messages.length,
	};
}

export function useSessionGc(): void {
	useEffect(() => {
		// 幂等：上一轮还有 await 没走完就不重入（tick 与会话切换可能撞在一起）
		let running = false;

		const run = async (): Promise<void> => {
			if (running) return;
			running = true;
			try {
				await runEnvironmentSessionGc(getEnvironments(), {
					getOpen: () => {
						const state = useSessionsStore.getState();
						return {
							activeSessionId: state.activeSessionId,
							open: state.sessions.map((session) => ({
								sessionId: session.sessionId,
								lastUsedAt: state.lastUsedAt[session.sessionId] ?? 0,
								messageCount: session.messageCount,
								readOnly: session.readOnly,
							})),
						};
					},
					entryOf,
					availability,
					unload,
					now: Date.now(),
					keep: KEEP,
				});
			} finally {
				running = false;
			}
		};

		void run();
		const timer = window.setInterval(() => void run(), TICK_MS);
		// 只订阅「打开集合 / 活跃会话」两个原始引用（切会话、开关会话即时判定）
		const unsubscribe = useSessionsStore.subscribe((state, prev) => {
			if (state.sessions !== prev.sessions || state.activeSessionId !== prev.activeSessionId) void run();
		});
		return () => {
			window.clearInterval(timer);
			unsubscribe();
		};
	}, []);
}
