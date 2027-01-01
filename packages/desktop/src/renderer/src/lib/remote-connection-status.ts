import { type EnvironmentRef, type RemoteConnectionStatus, sameEnvironment } from "@percho/shared";

export const MISSING_STATUS: RemoteConnectionStatus = Object.freeze({ revision: -1, state: "disconnected" });
const EMPTY_STATUSES: RemoteConnectionStatus[] = [];
Object.freeze(EMPTY_STATUSES);

/** With a full snapshot, a missing saved record is offline, never the scalar projection. */
export function statusForConnection(
	status: RemoteConnectionStatus,
	connectionId?: string,
): RemoteConnectionStatus {
	if (connectionId === undefined) return status;
	if (status.connections)
		return Object.hasOwn(status.connections, connectionId)
			? (status.connections[connectionId] ?? MISSING_STATUS)
			: MISSING_STATUS;
	return (status.connectionId ?? status.environment?.connectionId) === connectionId ? status : MISSING_STATUS;
}

export function statusForEnvironment(
	status: RemoteConnectionStatus,
	environment: EnvironmentRef,
): RemoteConnectionStatus {
	if (environment.kind !== "ssh") return MISSING_STATUS;
	const record = statusForConnection(status, environment.connectionId);
	return (
		record.environment
			? sameEnvironment(record.environment, environment)
			: record.state !== "connected"
	)
		? record
		: MISSING_STATUS;
}

export function connectedRemoteStatuses(status: RemoteConnectionStatus): RemoteConnectionStatus[] {
	const connected = (status.connections ? Object.values(status.connections) : [status]).filter(
		(record) => record.state === "connected" && !!record.environment,
	);
	return connected.length ? connected : EMPTY_STATUSES;
}
