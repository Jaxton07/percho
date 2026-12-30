import { environmentEntityRef, REMOTE_OUTCOME_UNKNOWN } from "@percho/shared";
import { type MessageKey, translate, useI18nStore } from "../i18n";
import { environmentPauseReason, isSessionSynchronizing } from "../stores/session-event-boundary";

const feedbackKeys = {
	offline: "remote.availability.operationOffline",
	changed: "remote.availability.operationConnectionChanged",
	syncing: "remote.availability.syncingHint",
	syncFailed: "remote.availability.syncFailedHint",
	session: "remote.synchronizing",
} as const satisfies Record<string, MessageKey>;

/** Localized connection or recovery feedback, distinct from a runtime rejection. */
export class RemoteOperationBlocked extends Error {
	readonly feedbackKey: MessageKey;

	constructor(reason: keyof typeof feedbackKeys) {
		const key = feedbackKeys[reason];
		super(translate(useI18nStore.getState().language, key));
		this.feedbackKey = key;
	}
}

/** A route change can be detected after the remote write returned. Read back, never replay. */
export function isRemoteWriteUncertain(error: unknown): boolean {
	if (error instanceof RemoteOperationBlocked) return error.feedbackKey === feedbackKeys.changed;
	return (error instanceof Error ? error.message : String(error)).includes(REMOTE_OUTCOME_UNKNOWN);
}

/** Use the same gate before preparing a composer send and again before dispatch. */
export function assertSessionCanSend(sessionId: string): void {
	const environment = environmentEntityRef(sessionId).environment;
	const blocked = environmentPauseReason(environment);
	if (blocked) throw new RemoteOperationBlocked(blocked);
	if (isSessionSynchronizing(sessionId, { allowRefresh: true })) throw new RemoteOperationBlocked("session");
}
