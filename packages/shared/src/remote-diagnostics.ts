/** Only these renderer transitions are eligible for the desktop SSH diagnostics log. */
export const REMOTE_DIAGNOSTIC_PREFIX = "[remote-desktop] ";
export type RendererRemoteDiagnostic =
	| "sync-failed"
	| "sync-recovered"
	| "unload-outcome-unknown"
	| "unload-request-failed";
