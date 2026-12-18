import type { InstalledPackageInfo, PackageUpdateResult } from "@percho/shared";

export const PACKAGE_CONNECTION_UNAVAILABLE = "PERCHO_PACKAGE_CONNECTION_UNAVAILABLE";

export interface PackageUpdateTarget {
	package: InstalledPackageInfo;
	targetVersion: string;
}

export type PackageUpdateState =
	| { status: "waiting" | "updating" }
	| { status: "finished"; result: PackageUpdateResult }
	| {
			status: "unknown";
			error: string;
			operationId?: string;
			operation?: "update" | "remove";
			targetVersion?: string;
	  }
	| { status: "not-run"; reason: "interrupted" | "failed" };

/** Inventory IDs already include the canonical installation and its scope and project. */
export function packageUpdateKey(pkg: Pick<InstalledPackageInfo, "id" | "scope">): string {
	return JSON.stringify([pkg.scope, pkg.id]);
}

export function isPackageUpdatePending(state: PackageUpdateState | undefined): boolean {
	return state?.status === "waiting" || state?.status === "updating";
}
