import { environmentKey } from "@percho/shared";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { statusForEnvironment } from "../../lib/remote-connection-status";
import {
	getChannelHistorySnapshot,
	mergeChannelHistoryPage,
	subscribeChannelHistory,
} from "../../stores/channel-history-cache";
import { type ChannelViewTarget, channelTargetKey } from "../../stores/channel-target";
import { useRemoteConnectionStore } from "../../stores/remote-connection";
import { channelApi } from "./channel-api";

type ViewState = { loading: boolean; enabled: boolean; error?: string };
type Owner = {
	attach: (notify: (state: ViewState) => void) => () => void;
	refresh: () => void;
	loadOlder: () => void;
};
const owners = new Map<string, Owner>();

function createOwner(target: ChannelViewTarget, id: string, isSourceCurrent: () => boolean): Owner {
	const api = channelApi(target.environment);
	const queryTarget = { databaseId: target.databaseId, projectRoot: target.projectRoot, topic: target.topic };
	const subscribers = new Set<(state: ViewState) => void>();
	let state: ViewState = { loading: false, enabled: false };
	let epoch = 0;
	let busy = false;
	let dirty = 1;
	let chainSequence: number | undefined;
	let configDirty = 1;
	let older = false;
	let lastWasOlder = false;
	let unsubscribe: (() => void) | undefined;
	let unsubscribeHistory: (() => void) | undefined;
	const update = (patch: Partial<ViewState>) => {
		state = { ...state, ...patch };
		for (const notify of subscribers) notify(state);
	};
	const run = async () => {
		if (busy || !subscribers.size || document.hidden || !isSourceCurrent()) return;
		busy = true;
		const capturedEpoch = epoch;
		const isCurrent = () =>
			epoch === capturedEpoch && subscribers.size > 0 && !document.hidden && isSourceCurrent();
		update({ loading: true });
		try {
			while (isCurrent() && !document.hidden && (configDirty || dirty || older)) {
				if (configDirty) {
					const sequence = configDirty;
					const config = await api.getChannelWatchConfig();
					if (!isCurrent()) return;
					if (configDirty === sequence) configDirty = 0;
					update({ enabled: config.enabled, error: undefined });
					if (configDirty) continue;
				}
				if (!state.enabled) break;
				const current = getChannelHistorySnapshot(target);
				if (older && current.olderCursor && (!dirty || !lastWasOlder)) {
					lastWasOlder = true;
					const page = await api.getChannelHistory({ ...queryTarget, cursor: current.olderCursor });
					if (!isCurrent()) return;
					older = false;
					mergeChannelHistoryPage(target, page);
					update({ error: undefined });
				} else if (dirty) {
					lastWasOlder = false;
					const sequence = chainSequence ?? dirty;
					const initial = current.frontier === undefined && !current.newerCursor;
					const request = current.newerCursor
						? { ...queryTarget, cursor: current.newerCursor }
						: current.frontier !== undefined
							? { ...queryTarget, after: current.frontier }
							: queryTarget;
					const page = await api.getChannelHistory(request);
					if (!isCurrent()) return;
					mergeChannelHistoryPage(target, page);
					update({ error: undefined });
					if (page.direction === "newer" && page.hasMore && page.nextCursor) {
						chainSequence = sequence;
					} else {
						chainSequence = undefined;
						if (dirty === sequence) dirty = 0;
					}
					const latest = getChannelHistorySnapshot(target);
					if (initial && latest.messages.some((m) => BigInt(m.id) > BigInt(latest.frontier ?? "0"))) dirty++;
				} else {
					older = false;
				}
			}
		} catch (error) {
			if (isCurrent()) update({ error: String(error) });
		} finally {
			busy = false;
			if (isCurrent()) update({ loading: false });
			else if (subscribers.size && isSourceCurrent()) void run();
			else if (!subscribers.size && owners.get(id) === owner) owners.delete(id);
		}
	};
	const refresh = () => {
		dirty++;
		void run();
	};
	const visibility = () => {
		if (!document.hidden) {
			configDirty++;
			refresh();
		}
	};
	const owner: Owner = {
		attach(notify) {
			const first = subscribers.size === 0;
			subscribers.add(notify);
			notify(state);
			if (first) {
				document.addEventListener("visibilitychange", visibility);
				unsubscribeHistory = subscribeChannelHistory(target, (change) => {
					if (change === "receipt") refresh();
				});
				try {
					unsubscribe = api.onChannelDataChanged((change) => {
						if (change.databaseId !== null && change.databaseId !== target.databaseId) return;
						if (change.projectRoot && change.projectRoot !== target.projectRoot) return;
						if (change.topic && change.topic !== target.topic) return;
						if (change.kind === "availability") configDirty++;
						refresh();
					});
					void run();
				} catch (error) {
					update({ loading: false, error: String(error) });
				}
			}
			return () => {
				subscribers.delete(notify);
				if (!subscribers.size) {
					epoch++;
					dirty++;
					configDirty++;
					unsubscribe?.();
					unsubscribe = undefined;
					unsubscribeHistory?.();
					unsubscribeHistory = undefined;
					document.removeEventListener("visibilitychange", visibility);
					if (!busy && owners.get(id) === owner) owners.delete(id);
				}
			};
		},
		refresh() {
			if (state.error && !state.enabled) configDirty++;
			refresh();
		},
		loadOlder() {
			older = true;
			void run();
		},
	};
	return owner;
}

/** Window-local history, shared and serialized per target and source generation. */
export function useChannelHistory(input: ChannelViewTarget) {
	const { databaseId, projectRoot, topic } = input;
	const kind = input.environment.kind;
	const connectionId = input.environment.kind === "ssh" ? input.environment.connectionId : undefined;
	const environmentId = input.environment.kind === "ssh" ? input.environment.environmentId : undefined;
	const target = useMemo<ChannelViewTarget>(
		() => ({
			environment:
				kind === "ssh"
					? { kind, connectionId: connectionId as string, environmentId: environmentId as string }
					: { kind },
			databaseId,
			projectRoot,
			topic,
		}),
		[kind, connectionId, environmentId, databaseId, projectRoot, topic],
	);
	const status = useRemoteConnectionStore((state) =>
		target.environment.kind === "local" ? undefined : statusForEnvironment(state.status, target.environment),
	);
	const id = channelTargetKey(target);
	const subscribe = useCallback((notify: () => void) => subscribeChannelHistory(target, notify), [target]);
	const getSnapshot = useCallback(() => getChannelHistorySnapshot(target), [target]);
	const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
	const connected =
		target.environment.kind === "local" ||
		(status?.state === "connected" &&
			!!status.environment &&
			environmentKey(status.environment) === environmentKey(target.environment));
	const [state, setState] = useState<ViewState>({ loading: false, enabled: false });
	const actions = useRef<Owner | undefined>(undefined);
	const generation = status?.generation;
	const instanceId = status?.instanceId;
	const epoch = status?.epoch;
	useEffect(() => {
		if (!connected) {
			actions.current = undefined;
			setState({ loading: false, enabled: false });
			return;
		}
		const ownerId = JSON.stringify([id, epoch, generation, instanceId]);
		const isSourceCurrent = () => {
			if (target.environment.kind === "local") return true;
			const current = statusForEnvironment(useRemoteConnectionStore.getState().status, target.environment);
			return (
				current.state === "connected" &&
				!!current.environment &&
				environmentKey(current.environment) === environmentKey(target.environment) &&
				current.epoch === epoch &&
				current.generation === generation &&
				current.instanceId === instanceId
			);
		};
		let owner = owners.get(ownerId);
		if (!owner) {
			owner = createOwner(target, ownerId, isSourceCurrent);
			owners.set(ownerId, owner);
		}
		actions.current = owner;
		const detach = owner.attach(setState);
		return () => {
			actions.current = undefined;
			detach();
		};
	}, [id, connected, epoch, generation, instanceId, target]);
	return {
		messages: snapshot.messages,
		page: snapshot.page,
		loading: state.loading,
		error: state.error,
		hasOlder: !!snapshot.olderCursor,
		loadOlder: () => actions.current?.loadOlder(),
		refresh: () => actions.current?.refresh(),
		enabled: state.enabled,
		connected,
	};
}
