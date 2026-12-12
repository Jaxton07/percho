import { environmentEntityRef, environmentKey, LOCAL_ENVIRONMENT, type SessionMeta } from "@percho/shared";
import { useEffect, useMemo, useSyncExternalStore } from "react";
import { getEnvironments, onEnvironmentsChanged } from "../../environment-registry";
import {
	getDailyDirectoriesRevision,
	getDailyDirsCached,
	isExcludedDailyCwd as isDailyCwd,
	onDailyDirectoriesChanged,
} from "../../lib/daily";
import { pathLastSegment } from "../../lib/path-display";
import { compareLegacyProjects, type ProjectEntry } from "../../lib/project-list";
import {
	deriveSidebarGroups,
	hideSidebarCatalogGroup,
	isPrimaryNavigationSession,
	projectSidebarCatalogSessions,
	sidebarCatalogQuery,
} from "../../lib/sidebar-groups";
import { useLocalSessionsStore } from "../../stores/local-sessions";
import { isProjectHidden, useProjectVisibilityStore } from "../../stores/project-visibility";
import { useProjectsStore } from "../../stores/projects";
import { useRemoteConnectionStore } from "../../stores/remote-connection";
import {
	catalogConnection,
	catalogConnectionKey,
	catalogQueryFacts,
	indexedSidebarSessions,
	isRejectedCatalogReference,
	useSessionCatalogStore,
} from "../../stores/session-catalog";
import { useSessionsStore } from "../../stores/sessions";
import { useSidebarProjectOrderStore } from "../../stores/sidebar-project-order";

export function usePagedSidebar(input: {
	addedProjects: string[];
	activeCwd: string | null;
	pinnedSessions: string[];
	pinnedProjects: string[];
	expandedGroups: string[];
	expandedGroupsTouched: boolean;
}) {
	const environments = useSyncExternalStore(onEnvironmentsChanged, getEnvironments);
	const dailyRevision = useSyncExternalStore(
		onDailyDirectoriesChanged,
		getDailyDirectoriesRevision,
		getDailyDirectoriesRevision,
	);
	const connectedEnvironment = useRemoteConnectionStore((s) =>
		s.status.state === "connected" && s.status.environment ? environmentKey(s.status.environment) : undefined,
	);
	const connection = useRemoteConnectionStore((s) => catalogConnectionKey(s.status));
	const watchedEnvironments = useMemo(
		() =>
			environments.filter(
				(environment) => environment.kind === "local" || environmentKey(environment) === connectedEnvironment,
			),
		[environments, connectedEnvironment],
	);
	const hiddenProjects = useProjectVisibilityStore((s) => s.hiddenProjects);
	const projectOrder = useSidebarProjectOrderStore((s) => s.order);
	const catalogs = useSessionCatalogStore((s) => s.byEnvironment);
	const memory = useSessionsStore((s) => s.sessions);
	const known = useProjectsStore((s) => s.allSessions);
	const pending = useLocalSessionsStore((s) => s.pending);
	const search = useProjectsStore((s) => s.search).trim();
	const referenceVersion = JSON.stringify(
		watchedEnvironments.map((environment) => {
			const catalog = catalogs[environmentKey(environment)];
			return [catalog?.projects?.revision, catalog?.referenceRevision];
		}),
	);
	useEffect(() => {
		useSessionCatalogStore.getState().retainSidebarSearch(search);
	}, [search]);
	useEffect(() => useSessionCatalogStore.getState().watch(LOCAL_ENVIRONMENT), []);
	useEffect(() => {
		const environment = watchedEnvironments.find((entry) => entry.kind === "ssh");
		if (environment)
			return useSessionCatalogStore.getState().watch(
				environment,
				catalogConnection(environment, connection, () => useRemoteConnectionStore.getState().status),
			);
	}, [watchedEnvironments, connection]);
	// biome-ignore lint/correctness/useExhaustiveDependencies: catalog and pending changes request a new observation
	useEffect(() => {
		const stop = watchedEnvironments.map((environment) =>
			useSessionCatalogStore.getState().verifyReferences(
				environment,
				input.pinnedSessions,
				catalogConnection(environment, connection, () => useRemoteConnectionStore.getState().status),
			),
		);
		return () => {
			for (const off of stop) off();
		};
	}, [watchedEnvironments, connection, input.pinnedSessions, referenceVersion, pending]);
	const candidates = useMemo(() => {
		const pins = new Set(input.pinnedSessions);
		const entries = new Map<string, SessionMeta>();
		const accept = (session: SessionMeta) => {
			const id = session.sessionId;
			const key = environmentKey(environmentEntityRef(id).environment);
			if (
				environmentKey(environmentEntityRef(session.cwd).environment) === key &&
				!isRejectedCatalogReference(catalogs[key], id, pending[id])
			)
				entries.set(id, session);
		};
		for (const session of [...known, ...memory]) {
			if (pins.has(session.sessionId) || !session.sessionFile) accept(session);
		}
		for (const catalog of Object.values(catalogs)) {
			for (const session of indexedSidebarSessions(catalog)) {
				if (pins.has(session.sessionId)) accept(session);
			}
			for (const [id, reference] of Object.entries(catalog.references ?? {})) {
				if (reference.status === "present" && pins.has(id)) accept(reference.meta);
			}
		}
		for (const session of Object.values(pending)) accept(session);
		return [...entries.values()];
	}, [catalogs, input.pinnedSessions, known, memory, pending]);
	// biome-ignore lint/correctness/useExhaustiveDependencies: the daily cache revision invalidates this classification-dependent projection
	const data = useMemo(() => {
		const projects = new Map<string, ProjectEntry>();
		const counts = new Map<string, number>();
		for (const environment of environments)
			for (const summary of catalogs[environmentKey(environment)]?.projects?.projects ?? []) {
				counts.set(summary.cwd, summary.sessionCount);
				if (!isDailyCwd(summary.cwd))
					projects.set(summary.cwd, {
						cwd: summary.cwd,
						name: pathLastSegment(summary.cwd) ?? summary.cwd,
						sessionCount: summary.sessionCount,
						lastActive: summary.lastActive,
						addedIndex: -1,
					});
			}
		for (const session of candidates) {
			if (
				session.archivedAt ||
				!isPrimaryNavigationSession(session) ||
				isDailyCwd(session.cwd) ||
				projects.has(session.cwd)
			)
				continue;
			projects.set(session.cwd, {
				cwd: session.cwd,
				name: pathLastSegment(session.cwd) ?? session.cwd,
				sessionCount: 0,
				lastActive: session.modifiedAt ?? session.createdAt,
				addedIndex: -1,
			});
		}
		for (const [index, cwd] of input.addedProjects.entries()) {
			if (isDailyCwd(cwd)) continue;
			const project = projects.get(cwd);
			projects.set(
				cwd,
				project
					? { ...project, addedIndex: index }
					: { cwd, name: pathLastSegment(cwd) ?? cwd, sessionCount: 0, lastActive: 0, addedIndex: index },
			);
		}
		const ranks = new Map(projectOrder.map((cwd, index) => [cwd, index]));
		const sorted = [...projects.values()].sort(
			(a, b) => (ranks.get(a.cwd) ?? -1) - (ranks.get(b.cwd) ?? -1) || compareLegacyProjects(a, b),
		);
		const groups = deriveSidebarGroups({
			sessions: [],
			projects: sorted,
			search: "",
			activeCwd: input.activeCwd,
			pinnedSessions: input.pinnedSessions,
			pinnedProjects: input.pinnedProjects,
			expandedGroups: input.expandedGroups,
			expandedGroupsTouched: input.expandedGroupsTouched,
		});
		const visible = (cwd: string) => {
			if (isProjectHidden(cwd, hiddenProjects)) return false;
			if (!search) return true;
			const environment = environmentEntityRef(cwd).environment;
			const key = environmentKey(environment);
			const facts = catalogQueryFacts(
				catalogs[key],
				sidebarCatalogQuery(cwd, search),
				environment.kind === "local" || key === connectedEnvironment,
				environment.kind === "ssh" ? connection : undefined,
			);
			return !hideSidebarCatalogGroup(
				search,
				facts.exhausted,
				() =>
					projectSidebarCatalogSessions(facts.page?.sessions ?? [], candidates, memory, cwd, search).length >
					0,
			);
		};
		return {
			...groups,
			dailies: groups.dailies
				.filter((group) => visible(group.cwd))
				.map((group) => ({ ...group, sessionCount: counts.get(group.cwd) ?? 0 })),
			projects: groups.projects
				.filter((group) => visible(group.cwd))
				.map((group) => ({ ...group, sessionCount: counts.get(group.cwd) ?? 0 })),
		};
	}, [
		catalogs,
		environments,
		hiddenProjects,
		projectOrder,
		dailyRevision,
		connectedEnvironment,
		connection,
		memory,
		search,
		candidates,
		input.addedProjects,
		input.activeCwd,
		input.pinnedSessions,
		input.pinnedProjects,
		input.expandedGroups,
		input.expandedGroupsTouched,
	]);
	return {
		data,
		verified: candidates,
		catalogs,
		environments,
		watchedEnvironments,
		dailyDirs: getDailyDirsCached(),
	};
}
