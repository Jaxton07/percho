/** Only these renderer transitions are eligible for the desktop SSH diagnostics log. */
export const RENDERER_REMOTE_DIAGNOSTICS = [
	"sync-failed",
	"sync-recovered",
	"active-history-failed",
	"models-load-failed",
	"unload-outcome-unknown",
	"unload-request-failed",
] as const;
export type RendererRemoteDiagnostic = (typeof RENDERER_REMOTE_DIAGNOSTICS)[number];

export interface RendererRemoteDiagnosticReport {
	kind: RendererRemoteDiagnostic;
	connectionId: string | null;
}
