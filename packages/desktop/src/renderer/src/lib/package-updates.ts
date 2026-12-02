import { type ConfiguredPackageInfo, configuredPackageKey, type PackageUpdateResult } from "@percho/shared";

export interface PackageUpdateTarget {
	source: string;
	scope: ConfiguredPackageInfo["scope"];
	targetVersion: string;
}

export type PackageUpdateState =
	| { status: "waiting" | "updating" }
	| { status: "finished"; result: PackageUpdateResult }
	| { status: "unknown"; error: string }
	| { status: "not-run"; reason: "interrupted" | "failed" };

/** Sessions in the same project share the same installed files. */
export function packageProjectContext(
	sessionId: string | null,
	sessions: readonly { sessionId: string; cwd: string }[],
): string | null {
	return sessions.find((session) => session.sessionId === sessionId)?.cwd ?? sessionId;
}

/** User installations are shared across projects; project results retain their installation context. */
export function packageUpdateKey(
	pkg: Pick<ConfiguredPackageInfo, "source" | "scope">,
	projectContext: string | null,
): string {
	const key = configuredPackageKey(pkg);
	return pkg.scope === "user" ? key : JSON.stringify([projectContext, key]);
}

export function isPackageUpdatePending(state: PackageUpdateState | undefined): boolean {
	return state?.status === "waiting" || state?.status === "updating";
}
