import { type ChannelDirectoryEntry, type EnvironmentRef, environmentKey } from "@percho/shared";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { getEnvironments, onEnvironmentsChanged } from "../../environment-registry";
import { statusForEnvironment } from "../../lib/remote-connection-status";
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
	configured?: boolean;
	retrying?: boolean;
	loading?: boolean;
	loadingStartedAt?: number;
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

export function useChannelDirectory(filter: DirectoryFilter, selectedEnvironment?: EnvironmentRef) {
	const [groups, setGroups] = useState<DirectoryGroup[]>([]);
	const sources = useRef(new Map<string, Source>());
	const filterRef = useRef(filter);
	const selectedKey = selectedEnvironment ? environmentKey(selectedEnvironment) : undefined;
	const previousSelectedKey = useRef(selectedKey);
	filterRef.current = filter;
	useEffect(() => {
		let alive = true;
		const map = sources.current;
		const visible = () =>
			useChannelNavigation.getState().sidebarMode === "channels" &&
			!useUiPreferencesStore.getState().sidebarCollapsed &&
			!document.hidden;
		const update = (environment: EnvironmentRef, patch: Partial<DirectoryGroup>, preserveEntries = false) => {
			if (!alive) return;
			const key = environmentKey(environment);
			setGroups((previous) => {
				const old = previous.find((item) => environmentKey(item.environment) === key);
				const next = { environment, enabled: false, entries: [], ...old, ...patch };
				const busy = next.loading || next.retrying;
				next.loadingStartedAt = busy
					? old?.filter === next.filter && (old?.loading || old?.retrying)
						? old.loadingStartedAt
						: Date.now()
					: undefined;
				if (preserveEntries && old && old.filter === patch.filter && !patch.entries?.length)
					next.entries = old.entries;
				return [...previous.filter((item) => environmentKey(item.environment) !== key), next].sort((a, b) =>
					environmentKey(a.environment).localeCompare(environmentKey(b.environment)),
				);
			});
		};
		const start = (environment: EnvironmentRef, identity: string): Source => {
			const api = channelApi(environment);
			const status = statusForEnvironment(useRemoteConnectionStore.getState().status, environment);
			let active = true;
			let enabled = false;
			let configSeq = 0;
			let directoryError = false;
			let retrying = false;
			let observing = false;
			let controller: ReturnType<typeof createDirectoryController> | undefined;
			let offEvent: (() => void) | undefined;
			let pending: Promise<unknown> = Promise.resolve();
			const current = () => {
				if (!alive || !active) return false;
				if (environment.kind === "local") return true;
				const now = statusForEnvironment(useRemoteConnectionStore.getState().status, environment);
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
				// Availability is also needed while hidden; only cancel reads started while observing.
				if (observing) {
					configSeq++;
					retrying = false;
					update(environment, { loaded: false, retrying: false, loading: false });
				}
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
					retrying = false;
					update(environment, { error: String(error), retrying: false });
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
					update(environment, {
						enabled,
						configured: true,
						...(directoryError && enabled ? {} : { error: undefined }),
						offline: false,
					});
					if (!enabled) {
						retrying = false;
						directoryError = false;
						update(environment, {
							retrying: false,
							loading: false,
							loaded: false,
							entries: [],
							cursor: undefined,
						});
						controller?.dispose();
						controller = undefined;
						return;
					}
					if (visible() && observing) {
						if (!controller) {
							const selectedFilter = filterRef.current;
							const selectedController = createDirectoryController({
								query: (cursor) => {
									const request = pending.then(() => {
										if (
											controller !== selectedController ||
											!current() ||
											!visible() ||
											!enabled ||
											filterRef.current !== selectedFilter
										)
											throw new Error("Directory request cancelled");
										return api.getChannelDirectory({ filter: selectedFilter, cursor });
									});
									pending = request.catch(() => {});
									return request;
								},
								current: () => current() && visible() && enabled && filterRef.current === selectedFilter,
								loading: (loading) => update(environment, { loading }),
								publish: (value) => {
									if ("error" in value) {
										directoryError = !!value.error;
										retrying = false;
									}
									update(
										environment,
										{ ...value, retrying, filter: selectedFilter, loaded: true },
										!!value.error,
									);
								},
							});
							controller = selectedController;
						}
						controller.refresh();
					}
				} catch (error) {
					if (current() && seq === configSeq) {
						retrying = false;
						enabled = false;
						controller?.dispose();
						controller = undefined;
						update(environment, {
							error: String(error),
							retrying: false,
							loading: false,
							loaded: false,
							cursor: undefined,
							offline: false,
						});
					}
				}
			};
			const offSettings = getSettingsStore(environment).subscribe((state, previous) => {
				if (state.channelWatchEnabled !== previous.channelWatchEnabled && current()) void config();
			});
			update(environment, {
				offline: false,
				configured: false,
				enabled: false,
				loaded: false,
				loading: false,
				retrying: false,
				error: undefined,
				entries: [],
				cursor: undefined,
				filter: filterRef.current,
			});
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
					if (current() && visible() && !retrying) {
						retrying = true;
						update(environment, { retrying: true });
						if (observing) void config();
						else observe();
					}
				},
				filter: () => {
					retrying = false;
					directoryError = false;
					update(environment, {
						retrying: false,
						loading: false,
						...(enabled && observing ? { error: undefined } : {}),
						filter: filterRef.current,
						loaded: false,
						entries: [],
						cursor: undefined,
					});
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
			const snapshot = useRemoteConnectionStore.getState().status;
			const wanted = getEnvironments().filter(
				(env) => env.kind === "local" || statusForEnvironment(snapshot, env).state === "connected",
			);
			const identities = new Map(
				wanted.map((env) => {
					const status = statusForEnvironment(snapshot, env);
					return [
						environmentKey(env),
						env.kind === "local"
							? "local"
							: JSON.stringify([status.epoch, status.generation, status.instanceId]),
					];
				}),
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
	useLayoutEffect(() => {
		const previous = previousSelectedKey.current;
		previousSelectedKey.current = selectedKey;
		if (previous !== selectedKey) {
			if (previous) sources.current.get(previous)?.filter();
			if (selectedKey) sources.current.get(selectedKey)?.filter();
		}
	}, [selectedKey]);
	return {
		groups: groups.map((group) =>
			group.filter === filter ? group : { ...group, entries: [], cursor: undefined, loaded: false },
		),
		more: (group: DirectoryGroup) => sources.current.get(environmentKey(group.environment))?.more(),
		retry: (group: DirectoryGroup) => sources.current.get(environmentKey(group.environment))?.retry(),
	};
}
