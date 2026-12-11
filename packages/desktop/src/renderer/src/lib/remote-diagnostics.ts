import { type EnvironmentRef, REMOTE_DIAGNOSTIC_PREFIX, type RendererRemoteDiagnostic } from "@percho/shared";

export function reportRemoteDiagnostic(kind: RendererRemoteDiagnostic, environment: EnvironmentRef): void {
	const connectionId = environment.kind === "ssh" ? environment.connectionId : null;
	console.warn(REMOTE_DIAGNOSTIC_PREFIX + JSON.stringify({ kind, connectionId }));
}
