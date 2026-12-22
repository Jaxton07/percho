import type { EnvironmentApi } from "@percho/shared";
import { projectGoalTime } from "../execution-handlers";
import type { PiBackend } from "../pi-backend";

type EventMethod = { [K in keyof EnvironmentApi]: K extends `on${string}` ? K : never }[keyof EnvironmentApi];

/** Explicit backend adapters, checked against the subscription contract rather than a second channel list. */
export function bindExecutionEvents(
	backend: PiBackend,
	emit: (method: EventMethod, payload: unknown) => void,
): () => void {
	const subscriptions: Pick<EnvironmentApi, EventMethod> = {
		onEvent: (handler) =>
			backend.onEvent((sessionId, event, sequence) =>
				handler({
					sessionId,
					event: event.type === "goal_update" ? projectGoalTime(event) : event,
					sequence: sequence ?? backend.getSessionEventSequence(sessionId),
				}),
			),
		onPermissionRequest: (handler) => backend.onPermissionRequest(handler),
		onPermissionResolved: (handler) => backend.onPermissionResolved(handler),
		onTrustResolved: (handler) => backend.onTrustResolved(handler),
		onTrustRequest: (handler) => backend.onTrustRequest(handler),
		onExtensionDialogRequest: (handler) => backend.onExtensionDialogRequest(handler),
		onExtensionDialogResolved: (handler) => backend.onExtensionDialogResolved(handler),
		onExtensionNotify: (handler) => backend.onExtensionNotify(handler),
		onExtensionEditorText: (handler) => backend.onExtensionEditorText(handler),
		onProviderLoginEvent: (handler) => backend.onLoginEvent(handler),
		onSkillRefresh: (handler) => backend.onSkillRefresh(handler),
		onMcpServersChanged: (handler) => backend.onMcpServersChanged(handler),
		onChannelSubscriptionsChanged: (handler) => backend.onChannelSubscriptionsChanged(handler),
		onScheduleChanged: (handler) => backend.onScheduleChanged(handler),
		onChannelDataChanged: (handler) => backend.onChannelDataChanged(handler),
		onSessionCatalogChanged: (handler) => backend.onSessionCatalogChanged(handler),
	};
	const offs = Object.entries(subscriptions).map(([method, subscribe]) =>
		subscribe((payload: unknown) => emit(method as EventMethod, payload)),
	);
	return () => {
		for (const off of offs) off();
	};
}
