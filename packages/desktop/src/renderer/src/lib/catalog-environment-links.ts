import { type EnvironmentRef, environmentKey } from "@percho/shared";
import { useEffect, useMemo, useRef } from "react";
import { useShallow } from "zustand/react/shallow";
import { useRemoteConnectionStore } from "../stores/remote-connection";
import { catalogConnection, catalogConnectionKey, useSessionCatalogStore } from "../stores/session-catalog";
import { statusForEnvironment } from "./remote-connection-status";

export function catalogEnvironmentSource(environment: EnvironmentRef, key: string | undefined) {
	return catalogConnection(environment, key, () =>
		statusForEnvironment(useRemoteConnectionStore.getState().status, environment),
	);
}

/** Only a target's own attachment change invalidates its catalog key. */
export function useCatalogEnvironmentLinks(environments: readonly EnvironmentRef[]) {
	const links = useRemoteConnectionStore(
		useShallow(({ status }) =>
			Object.fromEntries(
				environments.flatMap((environment) => {
					if (environment.kind !== "ssh") return [];
					const remote = statusForEnvironment(status, environment);
					return remote.state === "connected"
						? [[environmentKey(environment), catalogConnectionKey(remote)]]
						: [];
				}),
			),
		),
	);
	const online = useMemo(
		() =>
			environments.filter(
				(environment) => environment.kind === "local" || Object.hasOwn(links, environmentKey(environment)),
			),
		[environments, links],
	);
	return { online, links };
}

type AttachCatalog = (environment: EnvironmentRef, attachment: string | undefined) => () => void;

/** Reconcile work for changed sources (or a new query) without restarting healthy sources. */
export function useCatalogAttachments(
	environments: readonly EnvironmentRef[],
	links: Readonly<Record<string, string>>,
	attach: AttachCatalog,
): void {
	const active = useRef(
		new Map<string, { attachment: string | undefined; attach: AttachCatalog; stop: () => void }>(),
	);
	useEffect(() => {
		const wanted = new Map(environments.map((environment) => [environmentKey(environment), environment]));
		for (const [key, watch] of active.current) {
			if (!wanted.has(key) || watch.attachment !== links[key] || watch.attach !== attach) {
				watch.stop();
				active.current.delete(key);
			}
		}
		for (const [key, environment] of wanted) {
			if (active.current.has(key)) continue;
			const attachment = links[key];
			active.current.set(key, { attachment, attach, stop: attach(environment, attachment) });
		}
	}, [environments, links, attach]);
	useEffect(() => {
		const watches = active.current;
		return () => {
			for (const watch of watches.values()) watch.stop();
			watches.clear();
		};
	}, []);
}

const watchCatalog: AttachCatalog = (environment, key) =>
	useSessionCatalogStore.getState().watch(environment, catalogEnvironmentSource(environment, key));

export function useCatalogEnvironmentWatches(
	environments: readonly EnvironmentRef[],
	links: Readonly<Record<string, string>>,
): void {
	useCatalogAttachments(environments, links, watchCatalog);
}
