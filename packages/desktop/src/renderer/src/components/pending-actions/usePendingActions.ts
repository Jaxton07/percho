import {
	type EnvironmentRef,
	type ExtensionDialogRequest,
	type ExtensionDialogRespond,
	environmentEntityRef,
	environmentKey,
	type PermissionRequest,
	type RemoteConnectionStatus,
	sameEnvironment,
} from "@percho/shared";
import { useShallow } from "zustand/react/shallow";
import { getExecutionApi } from "../../environment-api";
import { type Translate, translate, useI18nStore } from "../../i18n";
import { errText } from "../../lib/error-text";
import {
	type PendingItem,
	type PendingSourceEntry,
	pendingItemId,
	pendingSessionHead,
	projectPendingItems,
	scheduledPendingContexts,
} from "../../lib/pending-actions";
import { statusForEnvironment } from "../../lib/remote-connection-status";
import { synchronizeInteractions, useInteractionStore } from "../../stores/interactions";
import { recoveryForEnvironment, useRemoteConnectionStore } from "../../stores/remote-connection";
import {
	openScheduledPlanChat,
	openScheduledRun,
	useScheduledTasksStore,
} from "../../stores/scheduled-tasks";
import {
	claimActivation,
	currentUserIntentToken,
	isLatestActivation,
	isLatestUserIntent,
} from "../../stores/session-navigation";
import { useSessionsStore } from "../../stores/sessions";
import { pushToast } from "../../stores/toasts";
import { useTranscriptStore } from "../../stores/transcript";

const observedRequestTimes = new Map<string, number>();

function observedAt(_request: object, key: string): number {
	let value = observedRequestTimes.get(key);
	if (value === undefined) {
		value = Date.now();
		if (observedRequestTimes.size > 200) {
			const oldest = observedRequestTimes.keys().next().value;
			if (oldest !== undefined) observedRequestTimes.delete(oldest);
		}
		observedRequestTimes.set(key, value);
	}
	return value;
}

function sameAttachment(left: RemoteConnectionStatus, right: RemoteConnectionStatus): boolean {
	return (
		left.state === "connected" &&
		right.state === "connected" &&
		left.generation === right.generation &&
		left.instanceId === right.instanceId &&
		left.epoch === right.epoch
	);
}

function remoteNavigationAvailable(environment: EnvironmentRef): boolean {
	if (environment.kind !== "ssh") return true;
	const state = useRemoteConnectionStore.getState();
	if (statusForEnvironment(state.status, environment).state !== "connected") return false;
	const recovery = recoveryForEnvironment(state, environment);
	return !recovery || recovery.state === "ready";
}

async function respondPermission(
	sessionId: string,
	request: PermissionRequest,
	answer: "allow" | "deny",
): Promise<void> {
	const requestId = request.id;
	const environment = environmentEntityRef(requestId).environment;
	const resolve = () => useTranscriptStore.getState().resolvePermission(sessionId, requestId);
	try {
		await getExecutionApi(requestId).respondPermission({ requestId, answer });
		resolve();
	} catch (error) {
		let pending = true;
		try {
			await synchronizeInteractions(environment);
			pending = Boolean(
				useTranscriptStore
					.getState()
					.bySession[sessionId]?.pendingPermissions.some((item) => item.id === requestId),
			);
		} catch {
			// Keep the original source state; the caller still reports the failed action.
		}
		if (!pending) return;
		throw error;
	}
}

async function respondDialog(
	sessionId: string,
	dialog: ExtensionDialogRequest,
	answer: ExtensionDialogRespond,
): Promise<void> {
	const requestId = dialog.id;
	const environment = environmentEntityRef(requestId).environment;
	const resolve = () => useTranscriptStore.getState().resolveExtensionDialog(sessionId, requestId);
	try {
		await getExecutionApi(requestId).respondExtensionDialog({ requestId, answer });
		resolve();
	} catch (error) {
		let pending = true;
		try {
			await synchronizeInteractions(environment);
			pending = Boolean(
				useTranscriptStore
					.getState()
					.bySession[sessionId]?.pendingDialogs.some((item) => item.id === requestId),
			);
		} catch {
			// Keep the original source state; the caller still reports the failed action.
		}
		if (!pending) return;
		throw error;
	}
}

export async function openPendingEntry(entry: PendingSourceEntry): Promise<void> {
	return openPendingSession(entry.sessionId);
}

export async function openPendingSession(sessionId: string): Promise<void> {
	const { environment, id: rawSessionId } = environmentEntityRef(sessionId);
	if (environment.kind === "local") {
		const snapshot = useScheduledTasksStore.getState().snapshot;
		const context = scheduledPendingContexts(snapshot).get(rawSessionId);
		if (context && context.plan.mode !== "wake" && context.session) {
			const trigger = document.activeElement instanceof HTMLElement ? document.activeElement : document.body;
			await openScheduledPlanChat(context.plan.id, context.session, trigger);
			return;
		}
	}
	if (useSessionsStore.getState().sessions.some((session) => session.sessionId === sessionId)) {
		useSessionsStore.getState().switchSession(sessionId);
		return;
	}
	const navigation = claimActivation();
	const intent = currentUserIntentToken();
	const original =
		environment.kind === "ssh"
			? statusForEnvironment(useRemoteConnectionStore.getState().status, environment)
			: undefined;
	const current = () => {
		if (!isLatestActivation(navigation) || !isLatestUserIntent(intent)) return false;
		if (environment.kind !== "ssh") return true;
		if (!remoteNavigationAvailable(environment)) return false;
		return Boolean(
			original &&
				sameAttachment(
					original,
					statusForEnvironment(useRemoteConnectionStore.getState().status, environment),
				),
		);
	};
	try {
		const summaries = await getExecutionApi(sessionId).getLoadedSessions();
		if (!current()) return;
		const found = summaries.find((item) => item.meta.sessionId === sessionId)?.meta;
		if (!found) {
			try {
				await synchronizeInteractions(environment);
			} catch {
				// The card stays visible until the source can reconcile.
			}
			if (current()) pushToast("warning", "remote.pendingExpired");
			return;
		}
		useSessionsStore.setState((state) => ({
			sessions: [...state.sessions.filter((item) => item.sessionId !== sessionId), found],
		}));
		useSessionsStore.getState().switchSession(sessionId);
	} catch (error) {
		if (current()) pushToast("warning", "toast.sessionOpenFailed", errText(error));
	}
}

function flatPendingSelector(state: ReturnType<typeof useTranscriptStore.getState>) {
	const result: Array<string | PermissionRequest | ExtensionDialogRequest> = [];
	for (const [sessionId, entry] of Object.entries(state.bySession)) {
		const head = pendingSessionHead(entry);
		if (!head) continue;
		result.push(sessionId, head.kind, head.kind === "permission" ? head.permission : head.dialog);
	}
	return result;
}

export function usePendingActions(): { items: PendingItem[]; open: (item: PendingItem) => void } {
	const flat = useTranscriptStore(useShallow(flatPendingSelector));
	const sessions = useSessionsStore((state) => state.sessions);
	const schedule = useScheduledTasksStore((state) => state.snapshot);
	const remote = useRemoteConnectionStore(
		useShallow((state) => ({ status: state.status, records: state.catalog.records })),
	);
	const interactionReady = useInteractionStore((state) => state.ready);
	const language = useI18nStore((state) => state.language);
	const t: Translate = (key, params) => translate(language, key, params);
	const entries: PendingSourceEntry[] = [];
	const entriesById = new Map<string, PendingSourceEntry>();
	for (let index = 0; index < flat.length; index += 3) {
		const sessionId = flat[index] as string;
		const kind = flat[index + 1] as "permission" | "dialog";
		const request = flat[index + 2] as PermissionRequest | ExtensionDialogRequest;
		const entry: PendingSourceEntry =
			kind === "permission"
				? { sessionId, kind, permission: request as PermissionRequest }
				: { sessionId, kind, dialog: request as ExtensionDialogRequest };
		entries.push(entry);
		const environment = environmentEntityRef(sessionId).environment;
		entriesById.set(pendingItemId(environment, request.id), entry);
	}
	const remoteAlias = (environment: EnvironmentRef): string | undefined => {
		if (environment.kind !== "ssh") return undefined;
		const record = remote.records.find(
			(item) =>
				item.connectionId === environment.connectionId &&
				item.binding?.environmentId === environment.environmentId,
		);
		if (record?.alias) return record.alias;
		const status = statusForEnvironment(remote.status, environment);
		return status.environment && sameEnvironment(status.environment, environment) ? status.alias : undefined;
	};
	const canAnswer = (_sessionId: string, requestId: string): boolean => {
		const environment = environmentEntityRef(requestId).environment;
		if (environment.kind === "local") return true;
		const status = statusForEnvironment(remote.status, environment);
		return status.state === "connected" && interactionReady[environmentKey(environment)] === true;
	};
	const items = projectPendingItems({
		entries,
		sessions,
		schedule,
		remoteAlias,
		canAnswer,
		observedAt,
		t,
		handlers: { respondPermission, respondDialog },
	});
	return {
		items,
		open: (item) => {
			if (item.scheduledFailure) {
				void openScheduledRun(item.scheduledFailure.planId, item.scheduledFailure.runId);
				return;
			}
			const entry = entriesById.get(item.id);
			if (entry) void openPendingEntry(entry);
		},
	};
}
