import { environmentEntityRef, environmentKey, LOCAL_ENVIRONMENT } from "@percho/shared";
import { useEffect, useMemo, useSyncExternalStore } from "react";
import { getEnvironments, onEnvironmentsChanged } from "../../environment-registry";
import { getDailyDirectoriesRevision, getDailyDirsCached, onDailyDirectoriesChanged } from "../../lib/daily";
import { deriveProjects } from "../../lib/project-list";
import {
	deriveSidebarGroups,
	hideSidebarCatalogGroup,
	projectSidebarCatalogSessions,
	sidebarCatalogQuery,
} from "../../lib/sidebar-groups";
import { sidebarProjectCandidates, sidebarProjectSummaries } from "../../lib/sidebar-projects";
import { useLocalSessionsStore } from "../../stores/local-sessions";
import { isProjectHidden, useProjectVisibilityStore } from "../../stores/project-visibility";
import { useProjectsStore } from "../../stores/projects";
import { useRemoteConnectionStore } from "../../stores/remote-connection";
import {
	catalogConnection,
	catalogConnectionKey,
	catalogQueryFacts,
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
	excludedSessions?: ReadonlySet<string>;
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
		const sessions = sidebarProjectCandidates(catalogs, known, memory, pending, input.pinnedSessions);
		const excluded = input.excludedSessions;
		return excluded?.size ? sessions.filter((session) => !excluded.has(session.sessionId)) : sessions;
	}, [catalogs, input.pinnedSessions, input.excludedSessions, known, memory, pending]);
	// biome-ignore lint/correctness/useExhaustiveDependencies: the daily cache revision invalidates this classification-dependent projection
	const data = useMemo(() => {
		const summaries = sidebarProjectSummaries(environments, catalogs);
		const counts = new Map(summaries.map((summary) => [summary.cwd, summary.sessionCount]));
		const ranks = new Map(projectOrder.map((cwd, index) => [cwd, index]));
		const sorted = deriveProjects(
			{ addedProjects: input.addedProjects, allSessions: candidates },
			summaries,
		).sort((a, b) => (ranks.get(a.cwd) ?? -1) - (ranks.get(b.cwd) ?? -1));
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
					projectSidebarCatalogSessions(
						facts.page?.sessions ?? [],
						candidates,
						memory,
						cwd,
						search,
						input.excludedSessions,
					).length > 0,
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
		input.excludedSessions,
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
