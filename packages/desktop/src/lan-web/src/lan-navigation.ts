import type {
	LanNavigationPage,
	LanNavigationProject,
	LanNavigationProjects,
	LanNavigationSession,
	LanNavigationSessionProject,
} from "@percho/shared";
import { useCallback, useEffect, useState } from "react";
import { create } from "zustand";
import { useLanStore } from "./store";

class NavigationError extends Error {
	constructor(readonly status: number) {
		super("Navigation unavailable");
	}
}
async function get<T>(token: string, path: string, params: Record<string, string> = {}): Promise<T> {
	const query = new URLSearchParams({ t: token, ...params });
	const response = await fetch(`/api/navigation${path}?${query}`, { cache: "no-store" });
	if (response.status === 401 && useLanStore.getState().token === token) useLanStore.getState().logout();
	if (!response.ok) throw new NavigationError(response.status);
	return response.json() as Promise<T>;
}

type ProjectList = { projects?: LanNavigationProject[]; loading: boolean; error: boolean };
export type NavigationGroup = {
	sessions?: LanNavigationSession[];
	cursor?: string;
	loading: boolean;
	failure?: { status: number; cursor?: string };
};
interface NavigationState {
	list: ProjectList;
	groups: Record<string, NavigationGroup>;
	initialGroup?: string | null;
	/** Once a folder is touched its local open/closed state always wins over the default. */
	folds: Record<string, boolean>;
}
const initial = (): NavigationState => ({
	list: { loading: false, error: false },
	groups: {},
	folds: {},
	initialGroup: undefined,
});
export const useNavigation = create<NavigationState>(initial);
let generation = 0;
useLanStore.subscribe((state, previous) => {
	if (state.token !== previous.token) {
		generation++;
		useNavigation.setState(initial());
	}
});

async function loadProjects() {
	const token = useLanStore.getState().token;
	if (!token || useNavigation.getState().list.loading) return;
	const current = generation;
	useNavigation.setState(({ list }) => ({ list: { ...list, loading: true, error: false } }));
	try {
		const { projects } = await get<LanNavigationProjects>(token, "");
		if (current !== generation) return;
		const visible = new Set(projects.map(({ id }) => id));
		useNavigation.setState(({ groups, folds }) => ({
			list: { projects, loading: false, error: false },
			groups: Object.fromEntries(Object.entries(groups).filter(([id]) => visible.has(id))),
			folds: Object.fromEntries(Object.entries(folds).filter(([id]) => visible.has(id))),
		}));
	} catch {
		if (current === generation)
			useNavigation.setState(({ list }) => ({ list: { ...list, loading: false, error: true } }));
	}
}

const EMPTY_PROJECTS: LanNavigationProject[] = [];
/** Shared read-only project choices; opening a consumer revalidates current desktop visibility. */
export function useLanProjects(enabled = true) {
	const list = useNavigation((state) => state.list);
	const token = useLanStore((state) => state.token);
	const connected = useLanStore((state) => state.status === "connected");
	useEffect(() => {
		if (enabled && token && connected) void loadProjects();
	}, [enabled, token, connected]);
	return {
		...list,
		projects: list.projects ?? EMPTY_PROJECTS,
		loaded: list.projects !== undefined,
		reload: loadProjects,
	};
}

export function useLanSessionProject(sessionId: string | null | undefined) {
	const token = useLanStore((state) => state.token);
	const projects = useNavigation((state) => state.list.projects);
	const connected = useLanStore((state) => state.status === "connected");
	const [attempt, setAttempt] = useState(0);
	const retry = () => setAttempt((n) => n + 1);
	const [result, setResult] = useState<{
		sessionId: string;
		token: string;
		attempt: number;
		projectId?: string | null;
		error?: true;
	}>();
	useEffect(() => {
		if (!sessionId || !token || !connected) return;
		let current = true;
		void get<LanNavigationSessionProject>(token, "/session", { sessionId })
			.then(({ projectId }) => {
				const visible = !projects || projects.some(({ id }) => id === projectId);
				if (current) setResult({ sessionId, token, attempt, projectId: visible ? projectId : null });
			})
			.catch((error) => {
				if (current)
					setResult(
						error instanceof NavigationError && error.status === 404
							? { sessionId, token, attempt, projectId: null }
							: { sessionId, token, attempt, error: true },
					);
			});
		return () => {
			current = false;
		};
	}, [sessionId, token, projects, connected, attempt]);
	if (!sessionId) return { projectId: null, error: false, retry };
	const current =
		result?.sessionId === sessionId && result.token === token && result.attempt === attempt
			? result
			: undefined;
	return { projectId: current?.projectId, error: current?.error === true, retry };
}

export async function loadLanGroup(id: string, cursor?: string) {
	const token = useLanStore.getState().token;
	const before = useNavigation.getState();
	if (
		!token ||
		before.groups[id]?.loading ||
		!before.list.projects?.some(({ id: projectId }) => projectId === id)
	)
		return;
	const current = generation;
	const update = (next: NavigationGroup) =>
		useNavigation.setState(({ groups, list }) =>
			list.projects?.some((project) => project.id === id) ? { groups: { ...groups, [id]: next } } : {},
		);
	const group = before.groups[id];
	update({ ...group, loading: true });
	try {
		const path = `/${encodeURIComponent(id)}/sessions`;
		const cached = group?.sessions ?? [];
		const rows = new Map((cursor ? cached : []).map((entry) => [entry.sessionId, entry]));
		// Refresh the already browsed range atomically so reopening the drawer doesn't hide the selected row.
		const previousCount = cursor ? 0 : cached.length;
		const maxPages = 1 + Math.ceil(previousCount / 20);
		let next = cursor;
		for (let index = 0; index < maxPages; index++) {
			const params: Record<string, string> = next ? { cursor: next } : {};
			if (previousCount > 20) params.limit = String(Math.min(100, Math.max(20, previousCount - rows.size)));
			const page = await get<LanNavigationPage>(token, path, params);
			if (current !== generation) return;
			for (const entry of page.sessions) if (entry.projectId === id) rows.set(entry.sessionId, entry);
			next = page.nextCursor;
			if (!next || rows.size >= previousCount) break;
		}
		update({ sessions: [...rows.values()], cursor: next, loading: false });
	} catch (error) {
		if (current !== generation) return;
		const status = error instanceof NavigationError ? error.status : 0;
		update({ ...group, loading: false, failure: { status, cursor } });
		if (status === 404) void loadProjects();
	}
}

export function useLanGroupToggle(id: string, open: boolean) {
	return useCallback(
		() =>
			useNavigation.setState(({ folds, initialGroup }) => ({
				initialGroup: initialGroup ?? null,
				folds: { ...folds, [id]: !open },
			})),
		[id, open],
	);
}
