import { type EnvironmentRef, environmentEntityRef, environmentKey } from "@percho/shared";

/** No event log: buffers only events arriving during one bounded baseline read. */
interface Boundary {
	generation: number;
	sequence: number;
	waiting: boolean;
	failed: boolean;
	resumable?: boolean;
	bytes: number;
	pending: Array<{ sequence: number; apply: () => void }>;
}
export type EnvironmentPauseReason = "offline" | "syncing" | "syncFailed";

export function createEventBoundary() {
	const pausedEnvironments = new Map<string, EnvironmentPauseReason>();
	function pauseEnvironmentEvents(
		environment: EnvironmentRef,
		reason: EnvironmentPauseReason = "syncing",
	): void {
		pausedEnvironments.set(environmentKey(environment), reason);
	}
	function environmentPauseReason(environment: EnvironmentRef) {
		return pausedEnvironments.get(environmentKey(environment));
	}
	function resumeEnvironmentEvents(environment: EnvironmentRef): void {
		pausedEnvironments.delete(environmentKey(environment));
	}
	function isEnvironmentSynchronizing(environment: EnvironmentRef): boolean {
		return pausedEnvironments.has(environmentKey(environment));
	}
	const boundaries = new Map<string, Boundary>();
	const resetListeners = new Set<(sessionId: string) => void>();
	function forgetSessionBoundary(sessionId: string): void {
		boundaries.delete(sessionId);
		for (const reset of resetListeners) reset(sessionId);
	}
	function pendingSessionBaselineToken(sessionId: string): number | undefined {
		const state = boundaries.get(sessionId);
		return state?.waiting ? state.generation : undefined;
	}
	function sessionBaselineToken(sessionId: string): number | undefined {
		return boundaries.get(sessionId)?.generation;
	}
	let generation = 0;
	function onSessionBoundaryReset(listener: (sessionId: string) => void): () => void {
		resetListeners.add(listener);
		return () => resetListeners.delete(listener);
	}
	function beginSessionBaseline(sessionId: string, preserveLive = false): number {
		const previous = boundaries.get(sessionId);
		const resumable = preserveLive && !previous?.waiting && !previous?.failed;
		const next = ++generation;
		boundaries.set(sessionId, {
			generation: next,
			sequence: resumable ? (previous?.sequence ?? 0) : 0,
			waiting: true,
			failed: false,
			resumable,
			bytes: 0,
			pending: [],
		});
		if (!resumable) for (const reset of resetListeners) reset(sessionId);
		return next;
	}
	function isCurrentSessionBaseline(sessionId: string, token: number): boolean {
		return boundaries.get(sessionId)?.generation === token;
	}
	function isSessionSynchronizing(sessionId: string, options: { allowRefresh?: boolean } = {}): boolean {
		const state = boundaries.get(sessionId);
		return state?.failed === true || (state?.waiting === true && !(state.resumable && options.allowRefresh));
	}
	function failSessionBaseline(sessionId: string, token: number): void {
		const state = boundaries.get(sessionId);
		if (state?.generation !== token) return;
		state.failed = true;
		state.pending = [];
		state.bytes = 0;
	}
	function replayPending(state: Boundary): void {
		state.waiting = false;
		const pending = state.pending;
		state.pending = [];
		state.bytes = 0;
		for (const event of pending)
			if (event.sequence > state.sequence) {
				state.sequence = event.sequence;
				event.apply();
			}
	}
	/** A speculative refresh can leave the installed view live if its buffer is intact. */
	function resumeSessionBaseline(sessionId: string, token: number): boolean {
		const state = boundaries.get(sessionId);
		if (state?.generation !== token || !state.resumable || !state.waiting || state.failed) return false;
		replayPending(state);
		return true;
	}
	function finishSessionBaseline(
		sessionId: string,
		token: number,
		sequence: number,
		install: () => void,
	): boolean {
		const state = boundaries.get(sessionId);
		if (state?.generation !== token) return false;
		if (state.failed) throw new Error("Session synchronization buffer exceeded; retry this session");
		for (const reset of resetListeners) reset(sessionId);
		install();
		state.sequence = sequence;
		replayPending(state);
		return true;
	}
	function acceptSessionEvent(
		sessionId: string,
		sequence: number | undefined,
		payload: unknown,
		apply: () => void,
	): void {
		if (sequence === undefined) {
			apply();
			return;
		}
		if (!Number.isSafeInteger(sequence) || sequence < 1) return;
		let state = boundaries.get(sessionId);
		if (!state && pausedEnvironments.has(environmentKey(environmentEntityRef(sessionId).environment))) {
			beginSessionBaseline(sessionId);
			state = boundaries.get(sessionId);
		}
		if (!state) {
			boundaries.set(sessionId, {
				generation: ++generation,
				sequence,
				waiting: false,
				failed: false,
				bytes: 0,
				pending: [],
			});
			apply();
			return;
		}
		if (state.failed || sequence <= state.sequence) return;
		if (state.waiting) {
			state.bytes += JSON.stringify(payload).length * 2;
			if (state.pending.length >= 8192 || state.bytes > 32 * 1024 * 1024) {
				state.failed = true;
				state.pending = [];
				state.bytes = 0;
				return;
			}
			state.pending.push({ sequence, apply });
			return;
		}
		state.sequence = sequence;
		apply();
	}

	return {
		pauseEnvironmentEvents,
		resumeEnvironmentEvents,
		environmentPauseReason,
		isEnvironmentSynchronizing,
		forgetSessionBoundary,
		pendingSessionBaselineToken,
		sessionBaselineToken,
		onSessionBoundaryReset,
		beginSessionBaseline,
		isCurrentSessionBaseline,
		isSessionSynchronizing,
		failSessionBaseline,
		resumeSessionBaseline,
		finishSessionBaseline,
		acceptSessionEvent,
	};
}
export const {
	pauseEnvironmentEvents,
	resumeEnvironmentEvents,
	environmentPauseReason,
	isEnvironmentSynchronizing,
	forgetSessionBoundary,
	pendingSessionBaselineToken,
	sessionBaselineToken,
	onSessionBoundaryReset,
	beginSessionBaseline,
	isCurrentSessionBaseline,
	isSessionSynchronizing,
	failSessionBaseline,
	resumeSessionBaseline,
	finishSessionBaseline,
	acceptSessionEvent,
} = createEventBoundary();
