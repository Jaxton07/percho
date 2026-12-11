import {
	type EnvironmentRef,
	isRemoteConnectionBusy,
	type RemoteConnectionStatus,
	sameEnvironment,
} from "@percho/shared";
import type { MessageKey } from "../../i18n";
import type { RemoteSessionRecovery } from "../../stores/remote-connection";
import type { RemoteCloudState } from "./RemoteCloudIcon";

/** Connection rows are keyed by record; projects must also match the bound environment. */
export function remoteAvailability(
	status: RemoteConnectionStatus,
	recovery: RemoteSessionRecovery | null,
	connectionId?: string,
	environment?: EnvironmentRef,
) {
	const active =
		connectionId !== undefined &&
		status.connectionId === connectionId &&
		(!environment || !status.environment || sameEnvironment(status.environment, environment));
	const failure = connectionId
		? (status.failures?.[connectionId] ??
			(active && (status.state === "error" || status.stopUnconfirmed) ? status : undefined))
		: undefined;
	const connectedEnvironment = active && status.state === "connected" ? status.environment : undefined;
	const online = !!connectedEnvironment;
	const sync =
		connectedEnvironment && recovery && sameEnvironment(connectedEnvironment, recovery.environment)
			? recovery
			: undefined;
	const dnsHint =
		failure?.errorKind === "network" &&
		/could not resolve hostname|name or service not known|temporary failure in name resolution|nodename nor servname provided|\b(?:ENOTFOUND|EAI_AGAIN)\b/i.test(
			failure.error ?? "",
		);
	const pending = active && isRemoteConnectionBusy(status);
	function presentation(cloud: RemoteCloudState, label: MessageKey, description: MessageKey) {
		return {
			cloud,
			label,
			description,
			active,
			online,
			failure,
			sync,
			syncError: sync?.state !== "ready" ? sync?.error : undefined,
			dnsHint,
			pending,
		};
	}
	if (pending)
		return presentation(
			"loading",
			status.targetConfirmation
				? "remote.ux.waitTarget"
				: status.phase
					? `remote.phase.${status.phase}`
					: `remote.${status.state}`,
			status.state === "reconnecting"
				? "remote.availability.reconnectHint"
				: "sidebarFeedback.offlineDescription",
		);
	if (sync?.state === "failed")
		return presentation("error", "remote.availability.syncFailed", "remote.availability.syncFailedHint");
	if (sync?.state === "recovering")
		return presentation("loading", "remote.availability.syncing", "remote.availability.syncingHint");
	if (failure?.errorKind === "network")
		return presentation("offline", "remote.availability.unreachable", "remote.ux.failure.network");
	if (failure || (active && status.state === "error"))
		return presentation("error", "remote.error", `remote.ux.failure.${failure?.errorKind ?? "other"}`);
	if (online) return presentation("connected", "remote.connected", "sidebarFeedback.connectedDescription");
	return presentation("offline", "remote.disconnected", "sidebarFeedback.offlineDescription");
}
