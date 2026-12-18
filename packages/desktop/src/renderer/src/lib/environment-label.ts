import type { EnvironmentRef, RemoteConnectionRecord } from "@percho/shared";

/** Display names never substitute for the full execution identity. */
export function environmentLabel(
	environment: EnvironmentRef,
	records: readonly RemoteConnectionRecord[],
	localLabel: string,
	unavailableLabel: string,
): string {
	if (environment.kind === "local") return localLabel;
	return (
		records.find(
			(record) =>
				record.connectionId === environment.connectionId &&
				record.binding?.environmentId === environment.environmentId,
		)?.alias ?? unavailableLabel
	);
}
