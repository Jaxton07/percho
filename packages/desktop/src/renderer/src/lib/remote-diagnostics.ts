import type { EnvironmentRef, RendererRemoteDiagnostic } from "@percho/shared";
import { getPi } from "../api";

export async function reportRemoteDiagnostic(
	kind: RendererRemoteDiagnostic,
	environment: EnvironmentRef,
): Promise<void> {
	const connectionId = environment.kind === "ssh" ? environment.connectionId : null;
	try {
		await getPi().remoteReportDiagnostic({ kind, connectionId });
	} catch {
		// Diagnostics must not change recovery or unload behavior if the desktop is shutting down.
	}
}
