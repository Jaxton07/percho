import {
	type EnvironmentRef,
	environmentEntityRef,
	environmentKey,
	type LoadedResources,
	type PackageInventory,
	sameEnvironment,
} from "@percho/shared";
import { useEffect, useState } from "react";
import { getExecutionApi } from "../../../environment-api";
import { statusForEnvironment } from "../../../lib/remote-connection-status";
import { useRemoteConnectionStore } from "../../../stores/remote-connection";
import { useSessionsStore } from "../../../stores/sessions";

export function useRuntimeSnapshot(environment: EnvironmentRef, inventory: PackageInventory | null) {
	const id = useSessionsStore((s) => s.activeSessionId);
	const session = useSessionsStore((s) => s.sessions.find((item) => item.sessionId === s.activeSessionId));
	const status = useRemoteConnectionStore((s) => statusForEnvironment(s.status, environment));
	const [snapshot, setSnapshot] = useState<{
		id: string;
		cwd: string;
		connection: string;
		inventory: PackageInventory | null;
		resources: LoadedResources;
	} | null>(null);
	const connected =
		environment.kind === "local" ||
		(status.state === "connected" &&
			!!status.environment &&
			sameEnvironment(status.environment, environment));
	const connection =
		environment.kind === "local"
			? "local"
			: `${status.state}:${status.generation}:${status.instanceId}:${status.epoch}:${status.environment ? environmentKey(status.environment) : ""}`;
	const cwd = session?.active ? session.cwd : undefined;
	const eligible =
		!!id && !!cwd && sameEnvironment(environmentEntityRef(id).environment, environment) && connected;
	useEffect(() => {
		let cancelled = false;
		setSnapshot(null);
		if (eligible && id && cwd) {
			void getExecutionApi(environment)
				.getLoadedResources({ sessionId: id })
				.then((resources) => {
					if (!cancelled) setSnapshot({ id, cwd, connection, inventory, resources });
				})
				.catch(() => {});
		}
		return () => {
			cancelled = true;
		};
	}, [id, cwd, connection, eligible, environment, inventory]);
	return eligible &&
		snapshot?.id === id &&
		snapshot.cwd === cwd &&
		snapshot.connection === connection &&
		snapshot.inventory === inventory
		? snapshot
		: null;
}
