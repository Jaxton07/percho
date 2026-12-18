import { createHash } from "node:crypto";
import { createLogger } from "@percho/backend";
import {
	REMOTE_CHANNELS,
	type RemoteConnectionStatus,
	type RendererRemoteDiagnosticReport,
} from "@percho/shared";

const log = createLogger("remote");
// Use the same anonymous reference for transport and renderer diagnostics. Never persist
// aliases, target addresses, agent paths, or text supplied by SSH/the remote runtime.
function connectionRef(connectionId: string | null) {
	return connectionId === null
		? "local"
		: createHash("sha256").update(connectionId).digest("hex").slice(0, 16);
}

export function logRemoteConnectionFailure(
	status: Omit<RemoteConnectionStatus, "revision">,
	wasConnected: boolean,
): void {
	log.warn("SSH connection failed", {
		connection: status.connectionId ? connectionRef(status.connectionId) : undefined,
		stage:
			status.failedPhase ??
			status.phase ??
			(status.stopUnconfirmed ? "stoppingService" : wasConnected ? "transport" : "connection"),
		category: status.errorKind ?? "other",
	});
}

export function logRendererRemoteDiagnostic(report: RendererRemoteDiagnosticReport): void {
	REMOTE_CHANNELS.remoteReportDiagnostic.validate(report);
	log.warn("Session availability", {
		category: report.kind,
		connection: connectionRef(report.connectionId),
	});
}
