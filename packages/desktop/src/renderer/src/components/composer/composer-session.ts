import { isRetiredRemoteDailyCwd } from "../../lib/daily";
import { assertSessionCanSend } from "../../lib/remote-operation-feedback";
import { useSessionsStore } from "../../stores/sessions";

export function isRetiredComposerSession(sessionId: string): boolean {
	return isRetiredRemoteDailyCwd(
		useSessionsStore.getState().sessions.find((meta) => meta.sessionId === sessionId)?.cwd,
	);
}

export function ensureComposerSession(sessionId: string | null | undefined): Promise<string | null> {
	if (sessionId) {
		assertSessionCanSend(sessionId);
		return Promise.resolve(sessionId);
	}
	const sessions = useSessionsStore.getState();
	if (!sessions.newSessionDraft) sessions.activateNewSessionDraft();
	// Promotion captures the draft's environment/model/thinking/permissions. Use its returned ID:
	// navigation while promotion is in flight must not redirect the submission.
	return sessions.createSession();
}
