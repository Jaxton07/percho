import { type EnvironmentRef, isRemoteConnectionBusy, sameEnvironment } from "@percho/shared";
import type { MessageKey } from "../../i18n";
import { recoveryForEnvironment, statusForConnection } from "../../stores/remote-connection";
import type { RemoteCloudState } from "./RemoteCloudIcon";

/** Connection rows are keyed by record; projects must also match the bound environment. */
export function remoteAvailability(
	store: Parameters<typeof recoveryForEnvironment>[0],
	connectionId?: string,
	environment?: EnvironmentRef,
) {
	const snapshot = store.status;
	const row = connectionId === undefined ? undefined : statusForConnection(snapshot, connectionId);
	const mismatched = environment && row?.environment && !sameEnvironment(row.environment, environment);
	const status = mismatched ? undefined : row;
	const failure =
		connectionId && !mismatched
			? (status?.failures?.[connectionId] ??
				snapshot.failures?.[connectionId] ??
				(status?.state === "error" || status?.stopUnconfirmed ? status : undefined))
			: undefined;
	const connectedEnvironment = status?.state === "connected" ? status.environment : undefined;
	const online = !!connectedEnvironment;
	const sync = connectedEnvironment ? recoveryForEnvironment(store, connectedEnvironment) : undefined;
	const dnsHint =
		failure?.errorKind === "network" &&
		/could not resolve hostname|name or service not known|temporary failure in name resolution|nodename nor servname provided|\b(?:ENOTFOUND|EAI_AGAIN)\b/i.test(
			failure.error ?? "",
		);
	const pending = !!status && isRemoteConnectionBusy(status);
	function presentation(cloud: RemoteCloudState, label: MessageKey, description: MessageKey) {
		return {
			cloud,
			label,
			description,
			status,
			online,
			failure,
			sync,
			syncError: sync?.state !== "ready" ? sync?.error : undefined,
			dnsHint,
			pending,
		};
	}
	if (pending && status)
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
	if (failure || status?.state === "error")
		return presentation("error", "remote.error", `remote.ux.failure.${failure?.errorKind ?? "other"}`);
	if (online) return presentation("connected", "remote.connected", "sidebarFeedback.connectedDescription");
	return presentation("offline", "remote.disconnected", "sidebarFeedback.offlineDescription");
}
