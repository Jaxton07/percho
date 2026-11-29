import { type EnvironmentRef, environmentEntityRef, environmentKey, type SessionMeta } from "@percho/shared";
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { getEnvironments, onEnvironmentsChanged } from "../../environment-registry";
import {
	getDailyDirectoriesRevision,
	isRetiredRemoteDailyCwd,
	onDailyDirectoriesChanged,
} from "../../lib/daily";
import { isPrimaryNavigationSession } from "../../lib/session-visibility";
import { isProjectHidden, useProjectVisibilityStore } from "../../stores/project-visibility";
import { useProjectsStore } from "../../stores/projects";
import { useRemoteConnectionStore } from "../../stores/remote-connection";
import { sessionCatalogPageKey, useSessionCatalogStore } from "../../stores/session-catalog";
import { useSessionsStore } from "../../stores/sessions";

export type SessionSearchItem = { session: SessionMeta; environment: EnvironmentRef; offline: boolean };
const transportKey = (status: ReturnType<typeof useRemoteConnectionStore.getState>["status"]) =>
	`${status.epoch ?? ""}:${status.instanceId ?? ""}:${status.generation ?? ""}`;

export function useSessionSearch(search: string): {
	items: SessionSearchItem[];
	loading: boolean;
	partial: boolean;
	hasMore: boolean;
	loadMore: () => void;
	retry: () => void;
} {
	const environments = useSyncExternalStore(onEnvironmentsChanged, getEnvironments, getEnvironments);
	useSyncExternalStore(onDailyDirectoriesChanged, getDailyDirectoriesRevision, getDailyDirectoriesRevision);
	const status = useRemoteConnectionStore((state) => state.status);
	const records = useRemoteConnectionStore((state) => state.catalog.records);
	const catalog = useSessionCatalogStore((state) => state.byEnvironment);
	const hiddenProjects = useProjectVisibilityStore((state) => state.hiddenProjects);
	const known = useProjectsStore((state) => state.allSessions);
	const memory = useSessionsStore((state) => state.sessions);
	const term = search.trim().toLowerCase();
	const [cachedWindow, setCachedWindow] = useState({ term: "", size: 20 });
	const cachedLimit = cachedWindow.term === term ? cachedWindow.size : 20;
	const query = useMemo(
		() => ({ search: term || undefined, archived: false, sort: "modified" as const, limit: 20 }),
		[term],
	);
	const online = useMemo(
		() =>
			environments.filter(
				(environment) =>
					environment.kind === "local" ||
					(status.state === "connected" &&
						status.environment &&
						environmentKey(environment) === environmentKey(status.environment)),
			),
		[environments, status.state, status.environment],
	);
	const connection = transportKey(status);
	useEffect(() => {
		if (connection !== transportKey(useRemoteConnectionStore.getState().status)) return;
		const store = useSessionCatalogStore.getState();
		const stops = online.map((environment) => store.watch(environment));
		for (const environment of online) void store.loadPage(environment, query);
		return () => {
			for (const environment of online) store.releasePage(environment, query);
			for (const stop of stops) stop();
		};
	}, [online, query, connection]);
	const key = sessionCatalogPageKey(query);
	const pages = online.map((environment) => catalog[environmentKey(environment)]?.pages[key]);
	const loading = pages.some((page) => !page || page.loading);
	const onlineHasMore = pages.some((page) => !!page?.nextCursor);
	const onlineKeys = new Set(online.map(environmentKey));
	const partial =
		records.some(
			(record) =>
				record.binding &&
				!onlineKeys.has(
					environmentKey({
						kind: "ssh",
						connectionId: record.connectionId,
						environmentId: record.binding.environmentId,
					}),
				),
		) ||
		pages.some((page) => !!page && !page.loading && (!!page.error || !page.complete || page.errors > 0)) ||
		known.some(
			(session) => !onlineKeys.has(environmentKey(environmentEntityRef(session.sessionId).environment)),
		) ||
		memory.some(
			(session) => !onlineKeys.has(environmentKey(environmentEntityRef(session.sessionId).environment)),
		);
	const items: SessionSearchItem[] = [];
	const seenIds = new Set<string>();
	const seenFiles = new Set<string>();
	const add = (session: SessionMeta, environment: EnvironmentRef, offline: boolean) => {
		if (seenIds.has(session.sessionId) || (session.sessionFile && seenFiles.has(session.sessionFile))) return;
		seenIds.add(session.sessionId);
		if (session.sessionFile) seenFiles.add(session.sessionFile);
		if (
			isProjectHidden(session.cwd, hiddenProjects) ||
			session.archivedAt ||
			!isPrimaryNavigationSession(session) ||
			isRetiredRemoteDailyCwd(session.cwd)
		)
			return;
		const rawId = environmentEntityRef(session.sessionId).id.toLowerCase();
		if (term && !(session.name ?? "").toLowerCase().includes(term) && !rawId.includes(term)) return;
		items.push({ session, environment, offline });
	};
	online.forEach((environment, index) => {
		for (const session of pages[index]?.sessions ?? []) add(session, environment, false);
	});
	for (const session of memory) {
		const environment = environmentEntityRef(session.sessionId).environment;
		if (onlineKeys.has(environmentKey(environment)) && session.active) add(session, environment, false);
	}
	const cachedKeys = new Set<string>();
	const cached = [...memory, ...known].sort(
		(a, b) => (b.modifiedAt ?? b.createdAt) - (a.modifiedAt ?? a.createdAt),
	);
	for (const session of cached) {
		const environment = environmentEntityRef(session.sessionId).environment;
		const source = online.findIndex((entry) => environmentKey(entry) === environmentKey(environment));
		const page = pages[source];
		if (source >= 0 && page?.complete && !page.error && page.errors === 0) continue;
		const before = items.length;
		add(session, environment, !onlineKeys.has(environmentKey(environment)));
		if (items.length > before) cachedKeys.add(session.sessionId);
	}
	items.sort(
		(a, b) =>
			(b.session.modifiedAt || b.session.createdAt) - (a.session.modifiedAt || a.session.createdAt) ||
			a.session.sessionId.localeCompare(b.session.sessionId),
	);
	let shownCached = 0;
	const visible = items.filter(
		(item) => !cachedKeys.has(item.session.sessionId) || ++shownCached <= cachedLimit,
	);
	const hasMore = onlineHasMore || cachedKeys.size > cachedLimit;
	const loadMore = useCallback(() => {
		if (cachedKeys.size > cachedLimit) setCachedWindow({ term, size: cachedLimit + 20 });
		const store = useSessionCatalogStore.getState();
		for (const environment of online) void store.loadPage(environment, query, true);
	}, [online, query, cachedKeys.size, cachedLimit, term]);
	const retry = useCallback(() => {
		const store = useSessionCatalogStore.getState();
		for (const environment of online) void store.loadPage(environment, query, false, true);
	}, [online, query]);
	return { items: visible, loading, partial, hasMore, loadMore, retry };
}
