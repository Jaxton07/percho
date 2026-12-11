import { createHash } from "node:crypto";
import { createLogger } from "@percho/backend";
import {
	REMOTE_DIAGNOSTIC_PREFIX,
	type RemoteConnectionStatus,
	type RendererRemoteDiagnostic,
} from "@percho/shared";

const log = createLogger("remote");
const rendererKinds = new Set<RendererRemoteDiagnostic>([
	"sync-failed",
	"sync-recovered",
	"unload-outcome-unknown",
	"unload-request-failed",
]);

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

/** Consume even malformed envelopes so the generic console logger never persists their payload. */
export function consumeRemoteDiagnostic(level: string, message: string): boolean {
	if (!message.startsWith(REMOTE_DIAGNOSTIC_PREFIX)) return false;
	if (level !== "warning" || message.length > 1024) return true;
	try {
		const report = JSON.parse(message.slice(REMOTE_DIAGNOSTIC_PREFIX.length));
		if (
			report &&
			rendererKinds.has(report.kind) &&
			(report.connectionId === null ||
				(typeof report.connectionId === "string" && report.connectionId.length > 0)) &&
			(!report.kind.startsWith("sync-") || report.connectionId !== null)
		) {
			log.warn("Session availability", {
				category: report.kind,
				connection: connectionRef(report.connectionId),
			});
		}
	} catch {
		// Malformed diagnostic envelopes are not forwarded to the console log.
	}
	return true;
}
