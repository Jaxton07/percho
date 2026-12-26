import { environmentEntityKey, sameEnvironment, type TaskNotificationClick } from "@percho/shared";
import { getPi } from "../api";
import { openPendingSession } from "../components/pending-actions/usePendingActions";
import { statusForEnvironment } from "../lib/remote-connection-status";
import { useRemoteConnectionStore } from "./remote-connection";
import { refreshScheduledTasks } from "./scheduled-tasks";
import { currentUserIntentToken } from "./session-navigation";
import { useSessionsStore } from "./sessions";
import { pushToast } from "./toasts";

/** Installed after workbench bootstrap, never gated by a particular session's history ACK. */
export function initTaskNotificationNavigation(openScheduledRun: (planId: string, runId: string) => unknown) {
	const intentAtReady = currentUserIntentToken();
	let disposed = false;
	let attempt = 0;
	const open = async ({ target, queued }: TaskNotificationClick) => {
		const ownAttempt = ++attempt;
		const intent = currentUserIntentToken();
		if (queued && currentUserIntentToken() !== intentAtReady) return;
		if (!target) {
			pushToast("warning", "notifications.targetUnavailable");
			return;
		}
		if ("planId" in target) {
			await openScheduledRun(target.planId, target.runId);
			return;
		}
		const id = environmentEntityKey(target.environment, target.sessionId);
		let remoteBoundary: { epoch: string; generation: number } | undefined;
		if (target.environment.kind === "ssh") {
			const snapshot = await getPi().remoteGetStatus();
			if (disposed || attempt !== ownAttempt) return;
			const status = statusForEnvironment(snapshot, target.environment);
			if (
				status.state !== "connected" ||
				!status.environment ||
				!status.epoch ||
				status.generation === undefined ||
				!sameEnvironment(status.environment, target.environment)
			) {
				pushToast("warning", "notifications.targetUnavailable");
				return;
			}
			useRemoteConnectionStore.getState().accept(snapshot);
			remoteBoundary = { epoch: status.epoch, generation: status.generation };
		}
		let started = false;
		const current = () =>
			!disposed &&
			ownAttempt === attempt &&
			(started || intent === currentUserIntentToken()) &&
			(!remoteBoundary ||
				(() => {
					const status = statusForEnvironment(useRemoteConnectionStore.getState().status, target.environment);
					return (
						status.state === "connected" &&
						status.epoch === remoteBoundary.epoch &&
						status.generation === remoteBoundary.generation &&
						!!status.environment &&
						sameEnvironment(status.environment, target.environment)
					);
				})());
		if (!current()) return;
		if ("interaction" in target) {
			// Preparing scheduled sessions can ask before they are openable as ordinary chats.
			if (target.environment.kind === "local") await refreshScheduledTasks();
			if (current()) await openPendingSession(id);
			return;
		}
		if (useSessionsStore.getState().sessions.some((meta) => meta.sessionId === id)) {
			useSessionsStore.getState().switchSession(id);
			return;
		}
		if (!target.sessionFile) {
			pushToast("warning", "notifications.targetUnavailable");
			return;
		}
		started = true;
		const result = await useSessionsStore
			.getState()
			.openFromHistory(
				environmentEntityKey(target.environment, target.sessionFile),
				(meta) => current() && meta.sessionId === id,
			);
		if (result.ok && result.meta.sessionId !== id && current())
			pushToast("warning", "notifications.targetUnavailable");
	};
	const unsubscribe = getPi().onTaskNotificationClick((click) => {
		void open(click).catch(() => {
			if (!disposed) pushToast("warning", "notifications.targetUnavailable");
		});
	});
	void getPi()
		.setTaskNotificationNavigationReady({ ready: true })
		.catch(() => {});
	return () => {
		disposed = true;
		attempt++;
		unsubscribe();
		void getPi()
			.setTaskNotificationNavigationReady({ ready: false })
			.catch(() => {});
	};
}
