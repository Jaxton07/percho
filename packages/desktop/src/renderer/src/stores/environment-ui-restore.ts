import {
	type EnvironmentUiState,
	environmentEntityRef,
	environmentKey,
	parseEnvironmentUiState,
	type SessionCatalogReference,
} from "@percho/shared";
import { getPi } from "../api";
import { getExecutionApi } from "../environment-api";
import { selectActiveCwd } from "../lib/active-cwd";
import {
	getDailyDirsCached,
	getLegacyRemoteDailyDirs,
	isRetiredRemoteDailyCwd,
	onDailyDirectoriesChanged,
	rememberDailyDirectory,
} from "../lib/daily";
import { markMixedWorkspaceState } from "../lib/mixed-workspace-state";
import { useNavigationPersistenceStatus } from "./navigation-persistence-status";
import { configureProjectVisibilityPersistence, useProjectVisibilityStore } from "./project-visibility";
import { useProjectsStore } from "./projects";
import { isWorkspaceRecording, useSessionWorkspaceStore } from "./session-workspace";
import { restoreSessionWorkspace } from "./session-workspace-restore";
import { useSessionsStore } from "./sessions";
import { useUiPreferencesStore } from "./ui-preferences";

let initialized = false;
let readSucceeded = false;
let pending: { state: EnvironmentUiState; version: number } | null = null;
let flushing: Promise<{ version: number; error: unknown } | null> | null = null;
let lastProjection = "";
// Invalid edits cannot enter the write queue; an older acknowledgement cannot repair them.
let projectionInvalid = false;
let version = 0;
let acknowledgedVersion = 0;
let lastSaved: EnvironmentUiState | null = null;
function project(): EnvironmentUiState {
	const projects = useProjectsStore.getState(),
		prefs = useUiPreferencesStore.getState(),
		workspace = useSessionWorkspaceStore.getState();
	const catalog = new Map(projects.allSessions.map((meta) => [meta.sessionId, meta]));
	for (const meta of useSessionsStore.getState().sessions) catalog.set(meta.sessionId, meta);
	const state = parseEnvironmentUiState({
		version: 1,
		projects: projects.addedProjects,
		hiddenProjects: useProjectVisibilityStore.getState().hiddenProjects,
		// Retired remote references classify hidden legacy data, never active daily spaces.
		dailyDirs: [...getDailyDirsCached(), ...getLegacyRemoteDailyDirs()],
		pinnedSessions: prefs.pinnedSessions,
		pinnedProjects: prefs.pinnedProjects,
		expandedGroups: prefs.expandedGroups,
		expandedGroupsTouched: prefs.expandedGroupsTouched,
		lastCwd: isRetiredRemoteDailyCwd(selectActiveCwd(useSessionsStore.getState()) ?? prefs.lastCwd)
			? null
			: (selectActiveCwd(useSessionsStore.getState()) ?? prefs.lastCwd),
		workspace: {
			members: workspace.members,
			activeFile: workspace.activeFile,
			recentFile: workspace.recentFile,
		},
		catalog: [...catalog.values()].filter((meta) => !meta.readOnly).slice(0, 10000),
	});
	if (!state) throw new Error("Invalid navigation preferences");
	return state;
}

export function getLastSavedEnvironmentUiState(): EnvironmentUiState | null {
	return lastSaved;
}

export async function flushEnvironmentUiState(): Promise<EnvironmentUiState> {
	if (!readSucceeded || !observing) throw new Error("Navigation preferences are not ready");
	let state: EnvironmentUiState;
	try {
		state = project();
		projectionInvalid = false;
	} catch (error) {
		projectionInvalid = true;
		useNavigationPersistenceStatus.setState({ saveError: true });
		throw error;
	}
	const projection = JSON.stringify(state);
	if (projection !== lastProjection) {
		lastProjection = projection;
		pending = { state, version: ++version };
	}
	const target = version;
	// Returning to the acknowledged projection repairs a validation error without a write.
	// Otherwise keep the failure visible until the pending save is actually acknowledged.
	if (lastSaved && acknowledgedVersion === target && useNavigationPersistenceStatus.getState().saveError)
		useNavigationPersistenceStatus.setState({ saveError: false });
	while (acknowledgedVersion < target || !lastSaved) {
		if (!flushing) {
			flushing = (async () => {
				while (pending) {
					const next = pending;
					pending = null;
					try {
						await getPi().saveEnvironmentUiState({ state: next.state });
					} catch (error) {
						pending ??= next;
						useNavigationPersistenceStatus.setState({ saveError: true });
						return { version: next.version, error };
					}
					lastSaved = next.state;
					acknowledgedVersion = next.version;
					if (acknowledgedVersion === version && !projectionInvalid)
						useNavigationPersistenceStatus.setState({ saveError: false });
				}
				return null;
			})().then((failure) => {
				flushing = null;
				return failure;
			});
		}
		const failure = await flushing;
		// A newer pending projection is independent of an older failed write.
		if (failure && acknowledgedVersion < target && failure.version >= target) throw failure.error;
	}
	return lastSaved;
}
function persist(): Promise<void> {
	const result = flushEnvironmentUiState().then(() => {});
	void result.catch((error) => console.warn("Environment navigation preferences could not be saved", error));
	return result;
}
/** Before React mounts: hydrate once, then observe the existing authoritative stores. */
export async function initEnvironmentUiState(): Promise<void> {
	configureProjectVisibilityPersistence({
		save: flushEnvironmentUiState,
		confirmed: () => lastSaved?.hiddenProjects ?? [],
	});
	if (initialized) return;
	initialized = true;
	useNavigationPersistenceStatus.setState({ read: "loading" });
	const epoch = useSessionWorkspaceStore.getState().epoch;
	let saved: EnvironmentUiState | null;
	try {
		saved = await getPi().loadEnvironmentUiState();
	} catch {
		initialized = false;
		useNavigationPersistenceStatus.setState({ read: "error" });
		return;
	}
	readSucceeded = true;
	lastSaved = saved;
	useNavigationPersistenceStatus.setState({ read: "ready" });
	if (saved) {
		markMixedWorkspaceState();
		for (const cwd of saved.dailyDirs) rememberDailyDirectory(cwd);
		useProjectVisibilityStore.setState({ hiddenProjects: saved.hiddenProjects ?? [] });
		useProjectsStore.setState((state) => ({
			addedProjects: saved.projects,
			allSessions: [
				...new Map([...saved.catalog, ...state.allSessions].map((meta) => [meta.sessionId, meta])).values(),
			],
		}));
		useUiPreferencesStore.setState({
			pinnedSessions: saved.pinnedSessions,
			pinnedProjects: saved.pinnedProjects,
			expandedGroups: saved.expandedGroups,
			expandedGroupsTouched: saved.expandedGroupsTouched,
			lastCwd: isRetiredRemoteDailyCwd(saved.lastCwd) ? null : saved.lastCwd,
		});
		if (isWorkspaceRecording() && useSessionWorkspaceStore.getState().epoch === epoch) {
			const current = useSessionWorkspaceStore.getState();
			const members = [
				...saved.workspace.members.filter(
					(member) =>
						!current.members.some((item) => item.file === member.file || item.sessionId === member.sessionId),
				),
				...current.members,
			];
			useSessionWorkspaceStore.setState({
				members,
				activeFile: current.activeFile,
				recentFile: current.recentFile ?? saved.workspace.recentFile,
			});
		}
	}
	if (saved) {
		startEnvironmentUiPersistence();
		if (useSessionWorkspaceStore.getState().epoch === epoch) void verifyMixedWorkspace(saved);
	}
}
/** A missing mixed snapshot can only be converted after legacy workspace restoration. */
let workspaceRestore: Promise<void> | undefined;
export async function finishNavigationRestore(): Promise<void> {
	if (!readSucceeded || observing) return;
	workspaceRestore ??= restoreSessionWorkspace()
		.then(
			() => {
				useNavigationPersistenceStatus.setState({ read: "ready" });
				startEnvironmentUiPersistence();
			},
			() => {
				useNavigationPersistenceStatus.setState({ read: "error" });
			},
		)
		.finally(() => {
			workspaceRestore = undefined;
		});
	await workspaceRestore;
}

export async function retryNavigationPersistence(): Promise<void> {
	const { read, saveError } = useNavigationPersistenceStatus.getState();
	if (read === "error") {
		useNavigationPersistenceStatus.setState({ read: "loading" });
		await initEnvironmentUiState();
		await finishNavigationRestore();
	} else if (read === "ready" && saveError) {
		await flushEnvironmentUiState();
	}
}

async function verifyMixedWorkspace(saved: EnvironmentUiState): Promise<void> {
	const epoch = useSessionWorkspaceStore.getState().epoch;
	let pinnedAtStart = useUiPreferencesStore.getState().pinnedSessions;
	const groups = new Map<
		string,
		{
			environment: ReturnType<typeof environmentEntityRef>["environment"];
			references: SessionCatalogReference[];
		}
	>();
	const add = (reference: SessionCatalogReference) => {
		const environment = environmentEntityRef(reference.sessionId ?? reference.sessionFile ?? "").environment;
		const key = environmentKey(environment);
		const group = groups.get(key) ?? { environment, references: [] };
		group.references.push(reference);
		groups.set(key, group);
	};
	for (const member of saved.workspace.members)
		add({ sessionId: member.sessionId, sessionFile: member.file });
	for (const sessionId of saved.pinnedSessions)
		if (!saved.workspace.members.some((member) => member.sessionId === sessionId)) add({ sessionId });
	for (const { environment, references } of groups.values()) {
		for (let i = 0; i < references.length; i += 100) {
			try {
				const results = await getExecutionApi(environment).verifySessionCatalog({
					references: references.slice(i, i + 100),
				});
				if (useSessionWorkspaceStore.getState().epoch !== epoch) return;
				for (const item of results) {
					if (item.status === "present" && item.meta)
						useProjectsStore.getState().mergeKnownSessions([item.meta]);
					if (item.status !== "missing" && item.status !== "archived") continue;
					const member = saved.workspace.members.find(
						(m) => m.file === item.reference.sessionFile && m.sessionId === item.reference.sessionId,
					);
					if (
						member &&
						useSessionWorkspaceStore
							.getState()
							.members.some((m) => m.file === member.file && m.sessionId === member.sessionId)
					)
						useSessionWorkspaceStore.getState().removeMember(member.file);
					const id = item.meta?.sessionId ?? item.reference.sessionId;
					if (
						id &&
						saved.pinnedSessions.includes(id) &&
						useUiPreferencesStore.getState().pinnedSessions === pinnedAtStart
					) {
						useUiPreferencesStore.getState().unpin(id);
						pinnedAtStart = useUiPreferencesStore.getState().pinnedSessions;
					}
				}
			} catch {
				// Offline and failed batches retain their saved identities and preferences.
			}
		}
	}
}
let observing = false;
function startEnvironmentUiPersistence(): void {
	if (observing || !readSucceeded) return;
	observing = true;
	useProjectsStore.subscribe(persist);
	useProjectVisibilityStore.subscribe(persist);
	useUiPreferencesStore.subscribe(persist);
	useSessionWorkspaceStore.subscribe(persist);
	useSessionsStore.subscribe(persist);
	onDailyDirectoriesChanged(() => {
		if (isRetiredRemoteDailyCwd(useUiPreferencesStore.getState().lastCwd))
			useUiPreferencesStore.setState({ lastCwd: null });
		return persist();
	});
	void persist();
}
