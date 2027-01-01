import { join } from "node:path";
import { JsonStore } from "@percho/backend";
import { type EnvironmentUiState, environmentEntityRef, parseEnvironmentUiState } from "@percho/shared";
import { app } from "electron";

const missing = Symbol("missing navigation");
let localProjectVisibilityRevision = 0;
export const localNavigationRevision = () => localProjectVisibilityRevision;

function localVisibility(state: EnvironmentUiState | null): string {
	const ids = (entries: string[]) =>
		entries.filter((entry) => environmentEntityRef(entry).environment.kind === "local").sort();
	return JSON.stringify([ids(state?.projects ?? []), ids(state?.hiddenProjects ?? [])]);
}
const store = () =>
	new JsonStore<unknown>({
		path: join(app.getPath("userData"), "environment-ui-state.json"),
		defaultValue: () => missing,
	});
let authorizeRemote: () => Promise<void> = async () => {
	throw new Error("Remote UI authorization is not initialized");
};
export function setEnvironmentUiAuthorization(authorize: () => Promise<void>): void {
	authorizeRemote = authorize;
}
function hasRemote(state: EnvironmentUiState | null): boolean {
	if (!state) return false;
	return [
		...state.projects,
		...(state.projectOrder ?? []),
		...(state.hiddenProjects ?? []),
		...state.dailyDirs,
		...state.pinnedSessions,
		...state.pinnedProjects,
		...state.expandedGroups,
		...(state.lastCwd ? [state.lastCwd] : []),
		...state.workspace.members.map((member) => member.file),
		...state.catalog.map((meta) => meta.sessionId),
	].some((key) => environmentEntityRef(key).environment.kind === "ssh");
}
async function readNavigation(): Promise<EnvironmentUiState | null> {
	const raw = await store().readStrict();
	if (raw === missing) return null;
	const state = parseEnvironmentUiState(raw);
	if (!state) throw new Error("Invalid environment navigation preferences");
	return state;
}
type LocalNavigationPreferences = Required<
	Pick<
		EnvironmentUiState,
		"projects" | "projectOrder" | "hiddenProjects" | "pinnedProjects" | "pinnedSessions"
	>
>;

/** LAN reads only acknowledged local preference fields, never the workspace or cached catalog. */
export async function loadLocalNavigationPreferences(): Promise<LocalNavigationPreferences> {
	const value = await store().readStrict();
	if (
		value !== missing &&
		(!value || typeof value !== "object" || !("version" in value) || value.version !== 1)
	)
		throw new Error("Invalid navigation preferences");
	const raw = value === missing ? {} : (value as Record<string, unknown>);
	const local = (field: keyof LocalNavigationPreferences, optional = false): string[] => {
		const entries = raw[field];
		if (entries === undefined && (optional || value === missing)) return [];
		if (!Array.isArray(entries)) throw new Error("Invalid navigation preferences");
		const ids = new Set<string>();
		for (const key of entries) {
			if (typeof key !== "string" || !key) throw new Error("Invalid navigation identity");
			const ref = environmentEntityRef(key);
			if (ref.environment.kind === "local") ids.add(ref.id);
		}
		return [...ids];
	};
	return {
		projects: local("projects"),
		projectOrder: local("projectOrder", true),
		hiddenProjects: local("hiddenProjects", true),
		pinnedProjects: local("pinnedProjects"),
		pinnedSessions: local("pinnedSessions"),
	};
}

export async function loadEnvironmentUiState(): Promise<EnvironmentUiState | null> {
	const state = await readNavigation();
	if (hasRemote(state)) await authorizeRemote();
	return state;
}
export async function saveEnvironmentUiState(value: unknown): Promise<void> {
	const state = parseEnvironmentUiState(value);
	if (!state) throw new Error("Invalid environment navigation preferences");
	const previous = await readNavigation();
	if (hasRemote(state) || hasRemote(previous)) await authorizeRemote();
	let visibilityChanged = false;
	await store().update((current) => {
		visibilityChanged = localVisibility(parseEnvironmentUiState(current)) !== localVisibility(state);
		return state;
	});
	if (visibilityChanged) localProjectVisibilityRevision++;
}
