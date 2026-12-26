type PendingCue = "approval" | "question";
export type VoiceCue = PendingCue | "done" | "scheduledDone" | "failed";

interface TaskOutcome {
	source: "session" | "scheduled";
	status: "completed" | "failed";
	sessionId?: string;
}

interface Store<T> {
	getState(): T;
	subscribe(listener: () => void): () => void;
}
interface SessionEntry {
	agentActive?: boolean;
	compacting?: boolean;
	subagents?: readonly { status: string }[];
	subagentReportPending?: boolean;
	goal?: { status: string; phase?: string } | null;
	pendingPermissions?: readonly { id: string }[];
	pendingDialogs?: readonly { id: string }[];
}

const PENDING_DELAY_MS = 1500;
const OUTCOME_BATCH_MS = 1500;
const QUIET_MS = 5000;
const AUTOMATIC_SUBAGENT_STATES = new Set(["queued", "starting", "running", "retrying", "cancelling"]);

export function watchVoiceAlerts({
	transcripts,
	sessions,
	subscribeOutcome,
	play,
	cancelCompletion,
}: {
	transcripts: Store<{ bySession: Record<string, SessionEntry> }>;
	sessions: Store<{ sessions: readonly { sessionId: string }[] }>;
	subscribeOutcome(listener: (outcome: TaskOutcome) => void): () => void;
	play(cue: VoiceCue, stillPending?: () => boolean): void;
	cancelCompletion(): void;
}): () => void {
	function read() {
		const open = new Set(sessions.getState().sessions.map(({ sessionId }) => sessionId));
		const pending = new Map<string, PendingCue>();
		let working = false;
		let unfinished = false;
		for (const [id, entry] of Object.entries(transcripts.getState().bySession)) {
			const permissions = entry.pendingPermissions ?? [];
			const dialogs = entry.pendingDialogs ?? [];
			for (const request of permissions)
				pending.set(JSON.stringify([id, "approval", request.id]), "approval");
			for (const request of dialogs) pending.set(JSON.stringify([id, "question", request.id]), "question");
			if (!open.has(id)) continue;
			// Stopping controls include waiting work. Completion cues must not treat waiting as runnable or as success.
			if (
				permissions.length ||
				dialogs.length ||
				entry.goal?.status === "active" ||
				entry.subagentReportPending ||
				entry.subagents?.some(({ status }) => status === "waiting" || AUTOMATIC_SUBAGENT_STATES.has(status))
			) {
				unfinished = true;
			} else if (entry.agentActive || entry.compacting) working = true;
		}
		return { pending, working, unfinished };
	}

	// Loading/enabling the plugin is not a new request or a completed turn.
	let previous = read();
	const queued = new Map<string, PendingCue>();
	let pendingTimer: ReturnType<typeof setTimeout> | undefined;
	let doneTimer: ReturnType<typeof setTimeout> | undefined;
	let scheduledDoneTimer: ReturnType<typeof setTimeout> | undefined;
	let failedTimer: ReturnType<typeof setTimeout> | undefined;
	let completionArmed = false;

	function changed() {
		const next = read();
		for (const id of queued.keys()) if (!next.pending.has(id)) queued.delete(id);
		for (const [id, cue] of next.pending) if (!previous.pending.has(id)) queued.set(id, cue);
		previous = next;

		if (queued.size === 0) {
			clearTimeout(pendingTimer);
			pendingTimer = undefined;
		} else {
			// A background question must not wait for unrelated chats to stop streaming.
			pendingTimer ??= setTimeout(() => {
				pendingTimer = undefined;
				const batch = [...queued];
				queued.clear();
				completionArmed = false;
				// Combine requests of the same kind, but do not let an approval hide a question.
				for (const cue of ["approval", "question"] as const) {
					const ids = batch.filter(([, kind]) => kind === cue).map(([id]) => id);
					if (ids.length) play(cue, () => ids.some((id) => previous.pending.has(id)));
				}
			}, PENDING_DELAY_MS);
		}

		// An intermediate reply is not a completion to replay when delegated work or a Goal eventually stops.
		if (next.unfinished) completionArmed = false;
		if (next.unfinished || next.working || queued.size) cancelCompletion();
		if (next.working || queued.size || !completionArmed) {
			clearTimeout(doneTimer);
			doneTimer = undefined;
		} else {
			// Only open chats participate in the existing all-quiet completion sound.
			doneTimer ??= setTimeout(() => {
				doneTimer = undefined;
				completionArmed = false;
				play("done");
			}, QUIET_MS);
		}
	}

	const stopTranscript = transcripts.subscribe(changed);
	const stopSessions = sessions.subscribe(changed);
	const stopOutcome = subscribeOutcome(({ source, status, sessionId }) => {
		if (status === "failed") {
			failedTimer ??= setTimeout(() => {
				failedTimer = undefined;
				play("failed");
			}, OUTCOME_BATCH_MS);
		} else if (source === "scheduled") {
			// A confirmed schedule result does not depend on which chats are open or busy.
			scheduledDoneTimer ??= setTimeout(() => {
				scheduledDoneTimer = undefined;
				play("scheduledDone");
			}, OUTCOME_BATCH_MS);
		} else if (sessions.getState().sessions.some((session) => session.sessionId === sessionId)) {
			completionArmed = true;
			changed();
		}
	});
	return () => {
		stopTranscript();
		stopSessions();
		stopOutcome();
		clearTimeout(pendingTimer);
		clearTimeout(doneTimer);
		clearTimeout(scheduledDoneTimer);
		clearTimeout(failedTimer);
	};
}
