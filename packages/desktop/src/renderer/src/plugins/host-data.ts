import { environmentEntityRef, sameEnvironment, type TaskVoiceOutcome } from "@percho/shared";
import { useCallback, useContext, useState, useSyncExternalStore } from "react";
import { getPi } from "../api";
import { environmentSupports, getExecutionApi } from "../environment-api";
import { getAttachedEnvironments, onAttachedEnvironmentsChanged } from "../environment-registry";
import { RemoteOperationBlocked } from "../lib/remote-operation-feedback";
import { useRemoteConnectionStore } from "../stores/remote-connection";
import {
	environmentPauseReason,
	onSessionBoundaryReset,
	sessionBaselineToken,
} from "../stores/session-event-boundary";
import { useSessionsStore } from "../stores/sessions";
import { PluginNameContext } from "./plugin-state";
import { useUiPluginRegistry } from "./registry";

export function subscribeTaskOutcome(listener: (outcome: TaskVoiceOutcome) => void): () => void {
	return getPi().onTaskVoiceOutcome(listener);
}

export type SessionUsage = Readonly<{
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number | null;
	cacheWriteTokens: number | null;
	/** Estimated cost recorded in the session, in USD. */
	cost: number;
}>;

export type SessionUsageResult =
	| Readonly<{ status: "loading" }>
	| Readonly<{ status: "ready"; data: SessionUsage; updatedAt: number; refreshing?: boolean }>
	| Readonly<{ status: "unavailable" }>
	| Readonly<{ status: "error" }>;

const LOADING = Object.freeze({ status: "loading" as const });
const UNAVAILABLE = Object.freeze({ status: "unavailable" as const });
const ERROR = Object.freeze({ status: "error" as const });

function activeTarget(): string | undefined {
	const { activeSessionId: sessionId, sessions } = useSessionsStore.getState();
	if (!sessionId || !sessions.some((meta) => meta.sessionId === sessionId && meta.active)) return;
	const { environment } = environmentEntityRef(sessionId);
	if (
		environmentPauseReason(environment) ||
		!getAttachedEnvironments().some((attached) => sameEnvironment(attached, environment))
	)
		return;
	return sessionId;
}

type UsageEntry = {
	sessionId: string;
	result: SessionUsageResult;
	reading: boolean;
	dirty: boolean;
	offEvents?: () => void;
};
const listeners = new Set<() => void>();
let entry: UsageEntry | undefined;
let stopObserving: (() => void) | undefined;
let reopening: string | undefined;

function notify(): void {
	for (const listener of listeners) listener();
}

function isCurrent(current: UsageEntry): boolean {
	return entry === current && activeTarget() === current.sessionId;
}

function refresh(current: UsageEntry): void {
	current.dirty = true;
	if (current.reading) return;
	current.reading = true;
	if (current.result.status === "ready" && !current.result.refreshing) {
		current.result = Object.freeze({ ...current.result, refreshing: true });
		notify();
	}
	queueMicrotask(() => void read(current));
}

async function read(current: UsageEntry): Promise<void> {
	if (!isCurrent(current)) return;
	current.dirty = false;
	let result: SessionUsageResult;
	try {
		const { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, cost } = await getExecutionApi(
			current.sessionId,
		).getStats({ sessionId: current.sessionId });
		const data = Object.freeze({
			inputTokens,
			outputTokens,
			cacheReadTokens: cacheReadTokens ?? null,
			cacheWriteTokens: cacheWriteTokens ?? null,
			cost,
		});
		result = Object.freeze({ status: "ready", data, updatedAt: Date.now() });
	} catch (error) {
		result = error instanceof RemoteOperationBlocked ? UNAVAILABLE : ERROR;
	}
	if (!isCurrent(current)) return;
	current.reading = false;
	// A completion during the request may postdate the captured statistics. Re-read just once.
	if (current.dirty) {
		refresh(current);
		return;
	}
	current.result = result;
	notify();
}

function clearEntry(): void {
	const previous = entry;
	entry = undefined;
	previous?.offEvents?.();
}

function synchronize(): void {
	if (reopening !== useSessionsStore.getState().activeSessionId) reopening = undefined;
	const active = activeTarget();
	const target = active === reopening ? undefined : active;
	if (target === entry?.sessionId) return;
	clearEntry();
	if (target) {
		const supported = environmentSupports(target, "getStats");
		const current: UsageEntry = {
			sessionId: target,
			result: supported ? LOADING : UNAVAILABLE,
			reading: false,
			dirty: false,
		};
		entry = current;
		if (supported) {
			const api = getExecutionApi(target);
			let lastSequence = 0;
			current.offEvents = api.onEvent(({ sessionId, event, sequence }) => {
				if (sessionId !== target) return;
				// SDK saves manual compaction usage before emitting its success. Automatic
				// compaction and agent_end (which can precede retries) are covered by agent_settled.
				if (
					event.type !== "agent_settled" &&
					!(event.type === "compaction_end" && event.reason === "manual" && event.result && !event.aborted)
				)
					return;
				if (!isCurrent(current) || (sequence !== undefined && sequence <= lastSequence)) return;
				lastSequence = sequence ?? lastSequence;
				refresh(current);
			});
			refresh(current);
		}
	}
	notify();
}

function subscribe(listener: () => void): () => void {
	listeners.add(listener);
	if (!stopObserving) {
		const cleanups = [
			useSessionsStore.subscribe((state, previous) => {
				if (state.activeSessionId !== previous.activeSessionId || state.sessions !== previous.sessions)
					synchronize();
			}),
			onAttachedEnvironmentsChanged(() => synchronize()),
			useRemoteConnectionStore.subscribe(() => synchronize()),
			onSessionBoundaryReset((sessionId) => {
				if (sessionId !== useSessionsStore.getState().activeSessionId) return;
				// Forget fences the old backend instance, even if the same ID stays selected.
				// A new transcript baseline releases that fence, but subsequent history
				// baselines can be installed without changing the attached backend instance.
				if (sessionBaselineToken(sessionId) === undefined) reopening = sessionId;
				else if (reopening === sessionId) reopening = undefined;
				else return;
				synchronize();
			}),
		];
		stopObserving = () => {
			for (const cleanup of cleanups) cleanup();
		};
		synchronize();
	}
	return () => {
		listeners.delete(listener);
		if (listeners.size) return;
		stopObserving?.();
		stopObserving = undefined;
		reopening = undefined;
		clearEntry();
	};
}

function getSnapshot(): SessionUsageResult {
	const target = activeTarget();
	if (!target) return UNAVAILABLE;
	return entry?.sessionId === target ? entry.result : LOADING;
}

/** Read only the active session of the current workbench, from inside a mounted UI plugin. */
export function useHostData(source: "sessionUsage"): SessionUsageResult {
	const name = useContext(PluginNameContext);
	const [load] = useState(() => (name ? useUiPluginRegistry.getState().activeLoads.get(name) : undefined));
	const eligible = useCallback(
		() =>
			name !== null && load !== undefined && useUiPluginRegistry.getState().activeLoads.get(name) === load,
		[name, load],
	);
	const subscribePlugin = useCallback(
		(listener: () => void) => {
			if (source !== "sessionUsage" || !eligible()) return () => {};
			const stopUsage = subscribe(listener);
			const stopRegistry = useUiPluginRegistry.subscribe(() => {
				if (eligible()) return;
				stopRegistry();
				stopUsage();
				listener();
			});
			return () => {
				stopRegistry();
				stopUsage();
			};
		},
		[eligible, source],
	);
	return useSyncExternalStore(subscribePlugin, () =>
		source === "sessionUsage" && eligible() ? getSnapshot() : UNAVAILABLE,
	);
}
