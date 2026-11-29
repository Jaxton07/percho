import { type ChannelDirectoryEntry, type EnvironmentRef, environmentKey } from "@percho/shared";
import { useEffect, useRef, useState } from "react";
import { getEnvironments, onEnvironmentsChanged } from "../../environment-registry";
import { useChannelNavigation } from "../../stores/channel-navigation";
import { useRemoteConnectionStore } from "../../stores/remote-connection";
import { getSettingsStore } from "../../stores/settings";
import { useUiPreferencesStore } from "../../stores/ui-preferences";
import { channelApi } from "./channel-api";
import { createDirectoryController } from "./directory-controller";

export type DirectoryFilter = "active" | "archived" | "all";
export type DirectoryGroup = {
	environment: EnvironmentRef;
	/** Which filter actually produced the cached entries, independent of the current control value. */
	filter?: DirectoryFilter;
	enabled: boolean;
	error?: string;
	entries: ChannelDirectoryEntry[];
	cursor?: string;
	loaded?: boolean;
	offline?: boolean;
};
type Source = {
	stop: () => void;
	more: () => void;
	retry: () => void;
	filter: () => void;
	visibility: () => void;
	identity: string;
};

export function useChannelDirectory(filter: DirectoryFilter) {
	const [groups, setGroups] = useState<DirectoryGroup[]>([]);
	const sources = useRef(new Map<string, Source>());
	const filterRef = useRef(filter);
	filterRef.current = filter;
	useEffect(() => {
		let alive = true;
		const map = sources.current;
		const visible = () =>
			useChannelNavigation.getState().sidebarMode === "channels" &&
			!useUiPreferencesStore.getState().sidebarCollapsed &&
			!document.hidden;
		const update = (environment: EnvironmentRef, patch: Partial<DirectoryGroup>) => {
			if (!alive) return;
			const key = environmentKey(environment);
			setGroups((previous) => {
				const old = previous.find((item) => environmentKey(item.environment) === key);
				const next = { environment, enabled: false, entries: [], ...old, ...patch };
				return [...previous.filter((item) => environmentKey(item.environment) !== key), next].sort((a, b) =>
					environmentKey(a.environment).localeCompare(environmentKey(b.environment)),
				);
			});
		};
		const start = (environment: EnvironmentRef, identity: string): Source => {
			const api = channelApi(environment);
			const status = useRemoteConnectionStore.getState().status;
			let active = true;
			let enabled = false;
			let configSeq = 0;
			let observing = false;
			let controller: ReturnType<typeof createDirectoryController> | undefined;
			let offEvent: (() => void) | undefined;
			let pending: Promise<unknown> = Promise.resolve();
			const current = () => {
				if (!alive || !active) return false;
				if (environment.kind === "local") return true;
				const now = useRemoteConnectionStore.getState().status;
				return (
					now.state === "connected" &&
					!!now.environment &&
					environmentKey(now.environment) === environmentKey(environment) &&
					now.generation === status.generation &&
					now.instanceId === status.instanceId &&
					now.epoch === status.epoch
				);
			};
			const stopObservation = () => {
				// Availability is also needed while hidden; visibility must not cancel that read.
				observing = false;
				offEvent?.();
				offEvent = undefined;
				controller?.dispose();
				controller = undefined;
			};
			const observe = () => {
				if (!current() || !visible()) {
					stopObservation();
					return;
				}
				if (observing) return;
				observing = true;
				try {
					offEvent = api.onChannelDataChanged((event) => {
						if (!current() || !visible()) return;
						if (event.kind === "availability") {
							void config();
							return;
						}
						controller?.changed(event.kind);
					});
				} catch (error) {
					observing = false;
					update(environment, { error: String(error) });
					return;
				}
				void config();
			};
			const config = async () => {
				const seq = ++configSeq;
				try {
					const result = await api.getChannelWatchConfig();
					if (!current() || seq !== configSeq) return;
					enabled = result.enabled;
					update(environment, { enabled, error: undefined, offline: false });
					if (!enabled) {
						controller?.dispose();
						controller = undefined;
						return;
					}
					if (visible() && observing) {
						if (!controller) {
							const selectedFilter = filterRef.current;
							controller = createDirectoryController({
								query: (cursor) => {
									const request = pending.then(() => {
										if (!current() || !visible() || !enabled || filterRef.current !== selectedFilter)
											throw new Error("Directory request cancelled");
										return api.getChannelDirectory({ filter: selectedFilter, cursor });
									});
									pending = request.catch(() => {});
									return request;
								},
								current: () => current() && visible() && enabled && filterRef.current === selectedFilter,
								publish: (value) => update(environment, { ...value, filter: selectedFilter, loaded: true }),
							});
						}
						controller.refresh();
					}
				} catch (error) {
					if (current() && seq === configSeq) update(environment, { error: String(error), offline: false });
				}
			};
			const offSettings = getSettingsStore(environment).subscribe((state, previous) => {
				if (state.channelWatchEnabled !== previous.channelWatchEnabled && current()) void config();
			});
			update(environment, { offline: false, loaded: false });
			if (visible()) observe();
			else void config();
			return {
				identity,
				stop: () => {
					active = false;
					stopObservation();
					offSettings();
				},
				more: () => controller?.more(),
				retry: () => {
					if (visible()) {
						if (observing) void config();
						else observe();
					}
				},
				filter: () => {
					controller?.dispose();
					controller = undefined;
					if (visible() && observing && enabled) void config();
				},
				visibility: () => {
					if (visible()) observe();
					else stopObservation();
				},
			};
		};
		const sync = () => {
			const status = useRemoteConnectionStore.getState().status;
			const wanted = getEnvironments().filter(
				(env) =>
					env.kind === "local" ||
					(status.state === "connected" &&
						status.environment &&
						environmentKey(status.environment) === environmentKey(env)),
			);
			const identities = new Map(
				wanted.map((env) => [
					environmentKey(env),
					env.kind === "local"
						? "local"
						: JSON.stringify([status.epoch, status.generation, status.instanceId]),
				]),
			);
			for (const [key, source] of map)
				if (identities.get(key) !== source.identity) {
					source.stop();
					map.delete(key);
					setGroups((old) =>
						old.map((group) =>
							environmentKey(group.environment) === key ? { ...group, offline: true } : group,
						),
					);
				}
			for (const environment of wanted) {
				const key = environmentKey(environment);
				const identity = identities.get(key);
				if (!map.has(key) && identity !== undefined) map.set(key, start(environment, identity));
			}
		};
		const offRegistry = onEnvironmentsChanged(sync);
		const offRemote = useRemoteConnectionStore.subscribe(sync);
		const visibility = () => {
			for (const source of map.values()) source.visibility();
		};
		const offNav = useChannelNavigation.subscribe(visibility);
		const offUi = useUiPreferencesStore.subscribe(visibility);
		document.addEventListener("visibilitychange", visibility);
		sync();
		return () => {
			alive = false;
			offRegistry();
			offRemote();
			offNav();
			offUi();
			document.removeEventListener("visibilitychange", visibility);
			for (const source of map.values()) source.stop();
			map.clear();
		};
	}, []);
	useEffect(() => {
		filterRef.current = filter;
		for (const source of sources.current.values()) source.filter();
	}, [filter]);
	return {
		groups: groups.map((group) =>
			group.filter === filter ? group : { ...group, entries: [], cursor: undefined, loaded: false },
		),
		more: (group: DirectoryGroup) => sources.current.get(environmentKey(group.environment))?.more(),
		retry: (group: DirectoryGroup) => sources.current.get(environmentKey(group.environment))?.retry(),
	};
}
