// @vitest-environment happy-dom

import {
	type EnvironmentRef,
	environmentEntityKey,
	environmentKey,
	LOCAL_ENVIRONMENT,
	type RemoteConnectionStatus,
	type SessionCatalogChange,
	type SessionCatalogProjects,
	type SessionCatalogVerification,
	type SessionMeta,
} from "@percho/shared";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { isExcludedDailyCwd } from "../../lib/daily";
import { initEnvironmentUiState } from "../../stores/environment-ui-restore";
import { useLocalSessionsStore } from "../../stores/local-sessions";
import { useProjectVisibilityStore } from "../../stores/project-visibility";
import { useProjectsStore } from "../../stores/projects";
import { useRemoteConnectionStore } from "../../stores/remote-connection";
import { useSessionCatalogStore } from "../../stores/session-catalog";
import { useSessionsStore } from "../../stores/sessions";
import { useUiPreferencesStore } from "../../stores/ui-preferences";
import { ProjectSection } from "./ProjectSection";
import { usePagedSidebar } from "./usePagedSidebar";
import { useSidebarBatching } from "./useSidebarBatching";

const api = vi.hoisted(() => ({
	querySessionProjects: vi.fn(),
	querySessionCatalog: vi.fn(),
	onSessionCatalogChanged: vi.fn((_notify: (event: SessionCatalogChange) => void) => () => {}),
	verifySessionCatalog: vi.fn(),
	loadEnvironmentUiState: vi.fn(),
	saveEnvironmentUiState: async () => {},
	saveUiState: async () => {},
	pickDirectory: vi.fn(),
	ensureProjectTrust: async () => {},
}));
vi.mock("../../api", () => ({ getPi: () => api }));
vi.mock("./SessionMenu", () => ({ useSessionMenu: () => ({ open: vi.fn(), element: null }) }));
vi.mock("../../environment-api", () => ({ getExecutionApi: () => api }));
vi.mock("../../environment-registry", () => ({
	getEnvironments: () => environments,
	onEnvironmentsChanged: () => () => {},
}));
const remote = { kind: "ssh", connectionId: "host", environmentId: "one" } as const;
const environments: EnvironmentRef[] = [LOCAL_ENVIRONMENT, remote];
const input = {
	addedProjects: [],
	activeCwd: "/new",
	pinnedSessions: [],
	pinnedProjects: [],
	expandedGroups: [],
	expandedGroupsTouched: false,
};
const meta = { sessionId: "new", cwd: "/new", createdAt: 1, name: "new" } as never;
let result: ReturnType<typeof usePagedSidebar>;
function Harness({
	pins = input.pinnedSessions,
	added = input.addedProjects,
}: {
	pins?: string[];
	added?: string[];
}) {
	result = usePagedSidebar({ ...input, pinnedSessions: pins, addedProjects: added });
	return null;
}
function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (reason: Error) => void;
	const promise = new Promise<T>((yes, no) => {
		resolve = yes;
		reject = no;
	});
	return { promise, resolve, reject };
}
afterEach(() => {
	useSessionCatalogStore.getState().clear();
	useLocalSessionsStore.setState({ pending: {} });
	api.verifySessionCatalog.mockReset();
	api.onSessionCatalogChanged.mockClear();
	useProjectsStore.setState({ allSessions: [], search: "" });
	useProjectVisibilityStore.setState({ hiddenProjects: [] });
	useSessionsStore.setState({ sessions: [] });
	useRemoteConnectionStore.setState({ status: { revision: 0, state: "disconnected" } });
	vi.unstubAllGlobals();
});

it("keeps the other remote project's catalog subscription when one host disconnects", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const second = { kind: "ssh", connectionId: "second", environmentId: "two" } as const;
	const a: RemoteConnectionStatus = {
		state: "connected",
		epoch: "main",
		revision: 1,
		generation: 1,
		connectionId: remote.connectionId,
		environment: remote,
	};
	const b: RemoteConnectionStatus = { ...a, connectionId: second.connectionId, environment: second };
	const subscriptions = [vi.fn(), vi.fn(), vi.fn()];
	for (const unsubscribe of subscriptions) api.onSessionCatalogChanged.mockReturnValueOnce(unsubscribe);
	api.querySessionProjects.mockResolvedValue({ projects: [], complete: true, revision: "hosts", errors: 0 });
	const root = createRoot(document.createElement("div"));
	environments.push(second);
	try {
		useRemoteConnectionStore.setState({ status: { ...b, connections: { host: a, second: b } } });
		await act(async () => root.render(<Harness />));
		expect(result.watchedEnvironments).toEqual([LOCAL_ENVIRONMENT, remote, second]);
		await act(() =>
			useRemoteConnectionStore.setState({
				status: {
					...a,
					state: "reconnecting",
					revision: 2,
					connections: { host: { ...a, state: "reconnecting" }, second: b },
				},
			}),
		);
		expect(result.watchedEnvironments).toEqual([LOCAL_ENVIRONMENT, second]);
		expect(subscriptions[0]).not.toHaveBeenCalled();
		expect(subscriptions[1]).toHaveBeenCalledOnce();
		expect(subscriptions[2]).not.toHaveBeenCalled();
		expect(api.onSessionCatalogChanged).toHaveBeenCalledTimes(3);
	} finally {
		await act(() => root.unmount());
		environments.pop();
	}
});

it("filters old remote daily projects from the live paged sidebar when an offline binding arrives", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	api.querySessionProjects.mockResolvedValue({ projects: [], complete: true, revision: "1", errors: 0 });
	const daily = environmentEntityKey(remote, "/agent/daily");
	const ordinary = environmentEntityKey(remote, "/work/daily");
	const root = createRoot(document.createElement("div"));
	await act(async () => root.render(<Harness added={[daily, ordinary]} />));
	expect(result.data.projects.map((project) => project.cwd)).toContain(daily);
	await act(() =>
		useRemoteConnectionStore.getState().acceptCatalog({
			epoch: "daily-test",
			revision: 1,
			lastSuccessfulConnectionId: null,
			records: [
				{
					connectionId: "host",
					alias: "host",
					revision: 1,
					binding: { environmentId: "one", uid: 1, canonicalAgentDir: "/agent" },
				},
			],
		}),
	);
	expect(result.data.projects.map((project) => project.cwd)).toEqual([ordinary]);
	expect(result.data.dailies.map((group) => group.cwd)).not.toContain(daily);
	expect(
		isExcludedDailyCwd(environmentEntityKey({ ...remote, environmentId: "replacement" }, "/agent/daily")),
	).toBe(false);
	await act(() => root.unmount());
});

it("hides exact project identities across summaries, added projects and pending runtime updates", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const remoteCwd = environmentEntityKey(remote, "/new");
	api.querySessionProjects.mockResolvedValue({
		projects: [{ cwd: "/new", sessionCount: 1, lastActive: 1 }],
		complete: true,
		revision: "hidden",
		errors: 0,
	});
	useSessionsStore.setState({ sessions: [meta] });
	const root = createRoot(document.createElement("div"));
	await act(async () => root.render(<Harness added={["/new", "/new-child", remoteCwd]} />));
	expect(result.data.projects.map((p) => p.cwd)).toContain("/new");
	await act(() => useProjectVisibilityStore.setState({ hiddenProjects: ["/new"] }));
	expect(result.data.projects.map((p) => p.cwd)).toEqual(expect.arrayContaining(["/new-child", remoteCwd]));
	expect(result.data.projects.map((p) => p.cwd)).not.toContain("/new");
	await act(() => useSessionsStore.setState({ sessions: [meta] }));
	expect(result.data.projects.map((p) => p.cwd)).not.toContain("/new");
	await act(() => useProjectVisibilityStore.setState({ hiddenProjects: [] }));
	expect(result.data.projects.map((p) => p.cwd)).toContain("/new");
	await act(() => root.unmount());
});

it("verifies more than 100 pinned sessions in bounded batches", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	api.querySessionProjects.mockResolvedValue({ projects: [], complete: true, revision: "pins", errors: 0 });
	api.verifySessionCatalog.mockImplementation(async ({ references }) => {
		if (references.length > 100) throw new Error("too many references");
		return references.map((reference: { sessionId: string }) => ({
			reference,
			status: "present",
			meta: { cwd: "/new", createdAt: 1, sessionId: reference.sessionId },
		}));
	});
	const pins = Array.from({ length: 205 }, (_, i) => `pin-${i}`);
	const root = createRoot(document.createElement("div"));
	await act(async () => root.render(<Harness pins={pins} />));
	expect(result.verified).toHaveLength(205);
	expect(api.verifySessionCatalog.mock.calls.map(([arg]) => arg.references.length)).toEqual(
		expect.arrayContaining([100, 5]),
	);
	expect(api.verifySessionCatalog.mock.calls.every(([arg]) => arg.references.length <= 100)).toBe(true);
	await act(() => root.unmount());
});

it("keeps a just-created session with a planned file visible when the index has not seen it", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const created: SessionMeta = {
		sessionId: "planned",
		cwd: "/planned",
		sessionFile: "/simulated/planned.jsonl",
		createdAt: 1,
		messageCount: 0,
		active: true,
	};
	api.querySessionProjects.mockResolvedValue({ projects: [], complete: true, revision: "plan", errors: 0 });
	api.verifySessionCatalog.mockImplementation(async ({ references }) =>
		references.map((reference: { sessionId: string }) => ({ reference, status: "missing" })),
	);
	useLocalSessionsStore.getState().record(created);
	const root = createRoot(document.createElement("div"));
	await act(async () => root.render(<Harness />));
	expect(result.data.projects.map((project) => project.cwd)).toContain(created.cwd);
	expect(result.verified.map((session) => session.sessionId)).toContain(created.sessionId);
	await act(() => root.unmount());
});

it("removes a fork with existing history on authoritative absence before its pathname enters the index", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const fork: SessionMeta = {
		sessionId: "RemovedFork",
		cwd: "/fork",
		sessionFile: "/simulation/fork.jsonl",
		createdAt: 1,
		messageCount: 3,
		active: false,
	};
	const summary = { projects: [], complete: true, revision: "fork", errors: 0 };
	api.querySessionProjects.mockResolvedValue(summary);
	await useSessionCatalogStore.getState().loadProjects(LOCAL_ENVIRONMENT);
	const check = deferred<SessionCatalogVerification[]>();
	api.verifySessionCatalog.mockReturnValue(check.promise);
	useLocalSessionsStore.getState().record(fork);
	const root = createRoot(document.createElement("div"));
	await act(async () => root.render(<Harness />));
	expect(result.data.projects.map((project) => project.cwd)).toContain(fork.cwd);
	await act(async () => check.resolve([{ reference: { sessionId: fork.sessionId }, status: "missing" }]));
	expect(result.data.projects.map((project) => project.cwd)).not.toContain(fork.cwd);
	expect(result.verified).toEqual([]);
	await act(() => root.unmount());
});

it("retains a verified pin after read failure, then hides it on authoritative absence without changing preferences", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const pinned: SessionMeta = {
		sessionId: "pin",
		cwd: "/new",
		sessionFile: "/simulated/pin.jsonl",
		createdAt: 1,
		messageCount: 1,
		active: false,
	};
	const pins = [pinned.sessionId];
	const root = createRoot(document.createElement("div"));
	let revision = 0;
	const projects = () => ({ projects: [], complete: true, revision: String(++revision), errors: 0 });
	api.querySessionProjects.mockImplementation(async () => projects());
	api.verifySessionCatalog.mockImplementation(async ({ references }) =>
		references.map((reference: { sessionId: string }) => ({ reference, status: "present", meta: pinned })),
	);
	useProjectsStore.setState({ allSessions: [pinned] });
	await act(async () => root.render(<Harness pins={pins} />));
	expect(result.verified).toEqual([pinned]);
	api.verifySessionCatalog.mockRejectedValue(new Error("cannot read"));
	await act(() => useSessionCatalogStore.getState().loadProjects(LOCAL_ENVIRONMENT));
	expect(result.verified).toEqual([pinned]);
	api.verifySessionCatalog.mockImplementation(async ({ references }) =>
		references.map((reference: { sessionId: string }) => ({ reference, status: "archived" })),
	);
	await act(() => useSessionCatalogStore.getState().loadProjects(LOCAL_ENVIRONMENT));
	expect(result.verified).toEqual([]);
	expect(pins).toEqual(["pin"]);
	await act(() => root.unmount());
});

it("only verifies unresolved references, ignoring replies for identities not requested", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const indexed: SessionMeta = {
		sessionId: "indexed",
		cwd: "/new",
		createdAt: 1,
		messageCount: 1,
		active: false,
	};
	const needed = { ...indexed, sessionId: "needed", name: "same title" };
	const offline = environmentEntityKey(remote, needed.sessionId);
	api.querySessionProjects.mockResolvedValue({
		projects: [],
		complete: true,
		revision: "indexed",
		errors: 0,
	});
	api.querySessionCatalog.mockResolvedValue({
		sessions: [indexed],
		complete: true,
		revision: "indexed",
		errors: 0,
	});
	const store = useSessionCatalogStore.getState();
	await store.loadProjects(LOCAL_ENVIRONMENT);
	await store.loadPage(LOCAL_ENVIRONMENT, { cwd: indexed.cwd, archived: false });
	api.verifySessionCatalog.mockImplementation(async ({ references }) => [
		{ reference: references[0], status: "present", meta: needed },
		{ reference: { sessionId: indexed.sessionId }, status: "archived" },
	]);
	const pins = [indexed.sessionId, needed.sessionId, offline];
	const root = createRoot(document.createElement("div"));
	await act(async () => root.render(<Harness pins={pins} />));
	expect(result.verified.map((session) => session.sessionId).sort()).toEqual(["indexed", "needed"]);
	expect(api.verifySessionCatalog).toHaveBeenCalledExactlyOnceWith({
		references: [{ sessionId: needed.sessionId }],
	});
	await act(() => root.unmount());
});

it("does not drop a replacement accepted while an older verification is in flight", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const original: SessionMeta = {
		sessionId: "replacement",
		cwd: "/new",
		createdAt: 1,
		messageCount: 1,
		active: true,
	};
	const newer = { ...original, name: "newer", createdAt: 2 };
	api.querySessionProjects.mockResolvedValue({
		projects: [],
		complete: true,
		revision: "pending",
		errors: 0,
	});
	await useSessionCatalogStore.getState().loadProjects(LOCAL_ENVIRONMENT);
	const old = deferred<SessionCatalogVerification[]>();
	api.verifySessionCatalog.mockReturnValueOnce(old.promise).mockResolvedValue([]);
	useLocalSessionsStore.getState().record(original);
	const root = createRoot(document.createElement("div"));
	await act(async () => root.render(<Harness />));
	await act(() => useLocalSessionsStore.getState().record(newer));
	await act(async () => old.resolve([{ reference: { sessionId: original.sessionId }, status: "archived" }]));
	expect(result.verified).toEqual([newer]);
	await act(() => root.unmount());
});

it("ignores a remote negative verification delivered by a prior connection", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const id = environmentEntityKey(remote, "pin");
	const pinned: SessionMeta = {
		sessionId: id,
		cwd: environmentEntityKey(remote, "/p"),
		createdAt: 1,
		messageCount: 1,
		active: false,
	};
	const old = deferred<SessionCatalogVerification[]>();
	api.querySessionProjects.mockResolvedValue({ projects: [], complete: true, revision: "same", errors: 0 });
	api.verifySessionCatalog
		.mockReturnValueOnce(old.promise)
		.mockResolvedValue([{ reference: { sessionId: id }, status: "present", meta: pinned }]);
	const connect = (generation: number) =>
		useRemoteConnectionStore.setState({
			status: { revision: generation, state: "connected", environment: remote, generation },
		});
	connect(1);
	const root = createRoot(document.createElement("div"));
	const pins = [id];
	await act(async () => root.render(<Harness pins={pins} />));
	await act(() => connect(2));
	await act(async () => old.resolve([{ reference: { sessionId: id }, status: "missing" }]));
	expect(result.verified).toEqual([pinned]);
	await act(() => root.unmount());
});

it("keeps a memory-created project after write-through and GC until indexed", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	api.querySessionProjects.mockResolvedValue({ projects: [], complete: true, revision: "1", errors: 0 });
	useSessionsStore.setState({ sessions: [meta] });
	const root = createRoot(document.createElement("div"));
	await act(async () => {
		root.render(<Harness />);
	});
	expect(result.data.projects.map((p) => p.cwd)).toContain("/new");
	await act(() => {
		useSessionsStore.setState({ sessions: [] });
	});
	expect(result.data.projects.map((p) => p.cwd)).toContain("/new");
	await act(() => {
		useProjectsStore.setState({ allSessions: [] });
	});
	expect(result.data.projects.map((p) => p.cwd)).not.toContain("/new");
	await act(() => root.unmount());
});

it("restores a cached empty remote search when the connection drops", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const cwd = environmentEntityKey(remote, "/remote-project");
	api.querySessionProjects.mockResolvedValue({ projects: [], complete: true, revision: "1", errors: 0 });
	api.querySessionCatalog.mockResolvedValue({ sessions: [], complete: true, revision: "1", errors: 0 });
	useProjectsStore.setState({ search: "missing" });
	useRemoteConnectionStore.setState({ status: { revision: 1, state: "connected", environment: remote } });
	const root = createRoot(document.createElement("div"));
	await act(async () => root.render(<Harness />));
	await act(async () => {
		await useSessionCatalogStore
			.getState()
			.loadPage(remote, { cwd, search: "missing", archived: false, limit: 6 });
		const key = environmentKey(remote);
		const catalog = useSessionCatalogStore.getState().byEnvironment[key];
		if (!catalog) throw new Error("missing remote catalog");
		useSessionCatalogStore.setState((state) => ({
			byEnvironment: {
				...state.byEnvironment,
				[key]: {
					...catalog,
					projects: {
						projects: [{ cwd, sessionCount: 1, archivedCount: 0, lastActive: 1 }],
						complete: true,
						revision: "1",
						errors: 0,
					},
				},
			},
		}));
	});
	expect(result.data.projects.map((project) => project.cwd)).not.toContain(cwd);
	await act(async () =>
		useRemoteConnectionStore.setState({
			status: { revision: 2, state: "disconnected", environment: remote },
		}),
	);
	expect(result.data.projects.map((project) => project.cwd)).toContain(cwd);
	await act(() => root.unmount());
});

it("keeps an empty SSH search visible on a scan-only event even before project summaries arrive", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const cwd = environmentEntityKey(remote, "/scan-project");
	const summary = deferred<SessionCatalogProjects>();
	const empty = { sessions: [], complete: true, revision: "scan-revision", errors: 0 };
	api.querySessionProjects
		.mockResolvedValueOnce({ projects: [], complete: true, revision: "local", errors: 0 })
		.mockReturnValue(summary.promise);
	api.querySessionCatalog.mockResolvedValue(empty);
	useProjectsStore.setState({ search: "missing" });
	useRemoteConnectionStore.setState({
		status: { revision: 1, state: "connected", environment: remote, generation: 1 },
	});
	await useSessionCatalogStore.getState().loadPage(remote, { cwd, search: "missing", archived: false });
	const root = createRoot(document.createElement("div"));
	await act(async () => root.render(<Harness added={[cwd]} />));
	expect(result.data.projects).toHaveLength(0);
	const notify = api.onSessionCatalogChanged.mock.calls.at(-1)?.[0];
	if (!notify) throw new Error("SSH catalog subscription missing");
	await act(() =>
		notify({
			revision: empty.revision,
			complete: true,
			scan: { id: "progress-only", startedAt: 1 },
		}),
	);
	expect(result.data.projects.map((project) => project.cwd)).toEqual([cwd]);
	await act(async () =>
		summary.resolve({ projects: [], complete: true, revision: empty.revision, errors: 0 }),
	);
	await act(() => root.unmount());
});

it("keeps an empty search project visible during a scan or project diagnostics", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	api.querySessionProjects.mockResolvedValue({
		projects: [{ cwd: "/p", sessionCount: 4, lastActive: 1 }],
		complete: true,
		revision: "1",
		errors: 0,
		scan: null,
	});
	api.querySessionCatalog.mockResolvedValue({
		sessions: [],
		complete: true,
		revision: "1",
		errors: 0,
		scan: null,
		diagnostics: { errors: 0, reasons: {} },
	});
	useProjectsStore.setState({ search: "missing" });
	const root = createRoot(document.createElement("div"));
	await act(async () => root.render(<Harness />));
	await act(async () => {
		await useSessionCatalogStore.getState().loadPage(LOCAL_ENVIRONMENT, {
			cwd: "/p",
			search: "missing",
			archived: false,
			limit: 6,
		});
	});
	expect(result.data.projects).toHaveLength(0);
	const key = environmentKey(LOCAL_ENVIRONMENT);
	const update = (scan: { id: string; startedAt: number } | null, errors: number) => {
		const state = useSessionCatalogStore.getState().byEnvironment[key];
		if (!state) throw new Error("missing catalog");
		const entry = Object.entries(state.pages)[0];
		if (!entry) throw new Error("missing page");
		const [pageKey, page] = entry;
		useSessionCatalogStore.setState({
			byEnvironment: {
				[key]: {
					...state,
					projects: state.projects && { ...state.projects, scan },
					pages: { ...state.pages, [pageKey]: { ...page, diagnostics: { errors, reasons: {} } } },
				},
			},
		});
	};
	await act(() => update({ id: "scan", startedAt: 1 }, 0));
	expect(result.data.projects).toHaveLength(1);
	await act(() => update(null, 1));
	expect(result.data.projects).toHaveLength(1);
	await act(() => update(null, 0));
	expect(result.data.projects).toHaveLength(0);
	await act(() => root.unmount());
});

it("keeps a complete but unexhausted empty search visible until the user reads its last page", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	api.querySessionProjects.mockResolvedValue({
		projects: [{ cwd: "/p", sessionCount: 4, lastActive: 1 }],
		complete: true,
		revision: "1",
		errors: 0,
	});
	const query = { cwd: "/p", search: "missing", archived: false };
	api.querySessionCatalog.mockImplementation(async ({ query: { cursor } }) => ({
		sessions: [],
		complete: true,
		revision: "1",
		errors: 0,
		nextCursor: cursor ? undefined : "next",
	}));
	useProjectsStore.setState({ search: "missing" });
	const root = createRoot(document.createElement("div"));
	await act(async () => root.render(<Harness />));
	await act(() => useSessionCatalogStore.getState().loadPage(LOCAL_ENVIRONMENT, query));
	expect(result.data.projects.map((project) => project.cwd)).toEqual(["/p"]);
	await act(() => useSessionCatalogStore.getState().loadPage(LOCAL_ENVIRONMENT, query, true));
	expect(result.data.projects).toHaveLength(0);
	await act(() => root.unmount());
});

it("keeps a failed search visible without letting its late error change the new term", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	api.querySessionProjects.mockResolvedValue({
		projects: [{ cwd: "/p", sessionCount: 4, lastActive: 1 }],
		complete: true,
		revision: "1",
		errors: 0,
	});
	const late = deferred<never>();
	api.querySessionCatalog
		.mockRejectedValueOnce(new Error("read failed"))
		.mockReturnValueOnce(late.promise)
		.mockResolvedValueOnce({ sessions: [], complete: true, revision: "1", errors: 0 });
	useProjectsStore.setState({ search: "missing" });
	const root = createRoot(document.createElement("div"));
	await act(async () => root.render(<Harness />));
	const first = { cwd: "/p", search: "missing", archived: false };
	await act(() => useSessionCatalogStore.getState().loadPage(LOCAL_ENVIRONMENT, first));
	expect(result.data.projects.map((project) => project.cwd)).toEqual(["/p"]);
	await act(() => {
		void useSessionCatalogStore.getState().loadPage(LOCAL_ENVIRONMENT, first);
	});
	await act(() => useProjectsStore.setState({ search: "new term" }));
	await act(() =>
		useSessionCatalogStore.getState().loadPage(LOCAL_ENVIRONMENT, { ...first, search: "new term" }),
	);
	expect(result.data.projects).toHaveLength(0);
	await act(async () => late.reject(new Error("old retry failed")));
	expect(result.data.projects).toHaveLength(0);
	await act(() => root.unmount());
});

it("waits for the matching search page before hiding an empty project", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	api.querySessionProjects.mockResolvedValue({
		projects: [{ cwd: "/p", sessionCount: 4, lastActive: 1 }],
		complete: true,
		revision: "1",
		errors: 0,
	});
	const page = deferred<{ sessions: never[]; complete: boolean; revision: string; errors: number }>();
	api.querySessionCatalog.mockReturnValue(page.promise);
	useProjectsStore.setState({ search: "missing" });
	const root = createRoot(document.createElement("div"));
	await act(async () => {
		root.render(<Harness />);
	});
	expect(result.data.projects).toHaveLength(1);
	await act(() => {
		void useSessionCatalogStore
			.getState()
			.loadPage(LOCAL_ENVIRONMENT, { cwd: "/p", search: "missing", archived: false, limit: 6 });
	});
	expect(result.data.projects).toHaveLength(1);
	await act(async () => {
		page.resolve({ sessions: [], complete: true, revision: "1", errors: 0 });
	});
	expect(result.data.projects).toHaveLength(0);
	await act(() => root.unmount());
});

it("only lets a current empty search page hide a project when summaries and pages race", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const query = { cwd: "/p", search: "needle", archived: false };
	const summary = {
		projects: [{ cwd: query.cwd, sessionCount: 1, lastActive: 1 }],
		complete: true,
		revision: "1",
		errors: 0,
	};
	const empty = { sessions: [], complete: true, revision: "1", errors: 0 };
	api.querySessionProjects.mockResolvedValue(summary);
	useProjectsStore.setState({ search: query.search });
	const root = createRoot(document.createElement("div"));
	const catalog = () => useSessionCatalogStore.getState();
	const visible = () => result.data.projects.map((project) => project.cwd);
	try {
		await act(async () => root.render(<Harness />));
		const nextSummary = deferred<typeof summary>();
		const oldPage = deferred<typeof empty>();
		api.querySessionProjects.mockReturnValueOnce(nextSummary.promise);
		api.querySessionCatalog.mockReturnValueOnce(oldPage.promise);
		await act(() => {
			void catalog().loadProjects(LOCAL_ENVIRONMENT);
			void catalog().loadPage(LOCAL_ENVIRONMENT, query);
		});
		await act(async () => nextSummary.resolve({ ...summary, revision: "2" }));
		await act(async () => oldPage.resolve(empty));
		expect(visible()).toEqual([query.cwd]);
		api.querySessionCatalog.mockResolvedValueOnce({ ...empty, revision: "3" });
		await act(() => catalog().loadPage(LOCAL_ENVIRONMENT, query));
		expect(visible()).toEqual([]); // A later page can be newer than the summary.
		api.querySessionProjects.mockResolvedValueOnce({ ...summary, revision: "2" });
		await act(() => catalog().loadProjects(LOCAL_ENVIRONMENT));
		expect(visible()).toEqual([]); // Re-reading the same summary is not a newer index version.
		api.querySessionProjects.mockResolvedValueOnce({ ...summary, revision: "4" });
		await act(() => catalog().loadProjects(remote));
		expect(visible()).toEqual([]); // Another environment cannot stale the local result.
		api.querySessionProjects.mockResolvedValueOnce({ ...summary, revision: "4" });
		await act(() => catalog().loadProjects(LOCAL_ENVIRONMENT));
		expect(visible()).toEqual([query.cwd]);
	} finally {
		await act(() => root.unmount());
	}
});

it("shows newest joins first across sources, retaining base positions through pinning, search and reconnect", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	vi.useFakeTimers();
	api.loadEnvironmentUiState.mockResolvedValue({
		projects: [],
		projectOrder: [],
		dailyDirs: [],
		pinnedSessions: [],
		pinnedProjects: [],
		expandedGroups: [],
		expandedGroupsTouched: true,
		lastCwd: null,
		workspace: { members: [], activeFile: null, recentFile: null },
		catalog: [],
	});
	const summary = (revision: string, ...entries: [string, number][]) => ({
		revision,
		projects: entries.map(([cwd, lastActive]) => ({ cwd, lastActive, sessionCount: 1 })),
		complete: true,
		errors: 0,
	});
	api.querySessionProjects.mockResolvedValue(summary("0"));
	api.verifySessionCatalog.mockResolvedValue([]);
	const oldSession: SessionMeta = {
		sessionId: "a-old",
		cwd: "/a",
		createdAt: 1,
		messageCount: 2,
		active: false,
	};
	api.querySessionCatalog.mockResolvedValue({
		sessions: [oldSession],
		revision: "1",
		complete: true,
		errors: 0,
	});
	await initEnvironmentUiState();
	function Navigation() {
		const addedProjects = useProjectsStore((state) => state.addedProjects);
		const search = useProjectsStore((state) => state.search);
		const pinnedProjects = useUiPreferencesStore((state) => state.pinnedProjects);
		const pinnedSessions = useUiPreferencesStore((state) => state.pinnedSessions);
		const expandedGroups = useUiPreferencesStore((state) => state.expandedGroups);
		const { data, verified } = usePagedSidebar({
			...input,
			addedProjects,
			pinnedProjects,
			pinnedSessions,
			expandedGroups,
			expandedGroupsTouched: true,
		});
		const batching = useSidebarBatching({ search, defaults: data.defaultExpandedKeys });
		return (
			<ProjectSection
				projects={data.projects}
				activeSessionId={null}
				batching={batching}
				paging={{ search, verified, pinnedSessions }}
				onTogglePin={useUiPreferencesStore.getState().toggleProjectPin}
				onRemoveProject={async (cwd) => {
					await useProjectsStore.getState().removeProject(cwd);
				}}
			/>
		);
	}
	const host = document.createElement("div");
	const root = createRoot(host);
	const show = () =>
		[...host.querySelectorAll("[data-sidebar-group-key]")].map((el) =>
			el.getAttribute("data-sidebar-group-key"),
		);
	const sessionsInA = () =>
		[...host.querySelectorAll('[data-sidebar-group-key="/a"] [data-session-id]')].map((el) =>
			el.getAttribute("data-session-id"),
		);
	const add = async (cwd: string) => {
		api.pickDirectory.mockResolvedValueOnce(cwd);
		await act(() => useProjectsStore.getState().addProject());
	};
	const pin = (cwd: string) => act(() => useUiPreferencesStore.getState().toggleProjectPin(cwd));
	try {
		await act(async () => root.render(<Navigation />));
		await add("/a");
		await act(async () => {
			api.querySessionProjects.mockResolvedValue(summary("1", ["/b", 4], ["/d", 2]));
			api.onSessionCatalogChanged.mock.calls[0]?.[0]({ revision: "1", complete: true, scan: null });
			await vi.runOnlyPendingTimersAsync();
		});
		expect(show()).toEqual(["/b", "/d", "/a"]);
		await pin("/d");
		await pin("/a");
		await add("/c");
		expect(show()).toEqual(["/a", "/d", "/c", "/b"]);
		await pin("/a");
		await pin("/d");
		expect(show()).toEqual(["/c", "/b", "/d", "/a"]);

		await act(async () => useUiPreferencesStore.getState().setExpandedGroups(["/a"]));
		expect(sessionsInA()).toEqual(["a-old"]);
		await act(async () => {
			useLocalSessionsStore.getState().record({ ...oldSession, sessionId: "a-new", modifiedAt: 120 });
			api.querySessionProjects.mockResolvedValue(summary("2", ["/a", 120], ["/d", 40], ["/b", 4]));
			await useSessionCatalogStore.getState().loadProjects(LOCAL_ENVIRONMENT);
		});
		expect(show()).toEqual(["/c", "/b", "/d", "/a"]);
		expect(sessionsInA()).toEqual(["a-new", "a-old"]);
		await act(() =>
			useProjectsStore
				.getState()
				.removeProject("/b")
				.then(() => {}),
		);
		expect(show()).toEqual(["/c", "/d", "/a"]);
		await add("/b");
		expect(show()).toEqual(["/c", "/b", "/d", "/a"]);

		api.querySessionCatalog.mockResolvedValue({ sessions: [], revision: "2", complete: true, errors: 0 });
		await act(async () => useProjectsStore.getState().setSearch("no match"));
		await act(() =>
			useSessionCatalogStore
				.getState()
				.loadPage(LOCAL_ENVIRONMENT, { cwd: "/c", search: "no match", archived: false }),
		);
		expect(show()).not.toContain("/c");
		await act(async () => {
			useProjectsStore.getState().setSearch("");
			useUiPreferencesStore.getState().setExpandedGroups(["/b"]);
		});
		expect(show()).toEqual(["/c", "/b", "/d", "/a"]);

		const remoteB = environmentEntityKey(remote, "/b");
		const connect = (generation: number) =>
			act(async () =>
				useRemoteConnectionStore.setState({
					status: { revision: generation, state: "connected", environment: remote, generation },
				}),
			);
		api.querySessionProjects.mockResolvedValue(summary("remote", [remoteB, 1]));
		await connect(1);
		expect(show()).toEqual([remoteB, "/c", "/b", "/d", "/a"]);
		await act(() => {
			useRemoteConnectionStore.setState({ status: { revision: 2, state: "disconnected" } });
			useSessionCatalogStore.getState().clear(remote);
		});
		expect(show()).toEqual(["/c", "/b", "/d", "/a"]);
		await add("/e");
		await connect(3);
		const previous = ["/e", remoteB, "/c", "/b", "/d", "/a"];
		expect(show()).toEqual(previous);

		const pinned = {
			...oldSession,
			sessionId: "pinned-only",
			cwd: "/pinned-only",
			sessionFile: "/history/pin.jsonl",
		};
		api.verifySessionCatalog.mockImplementation(async ({ references }) =>
			references.flatMap((reference: { sessionId: string }) =>
				reference.sessionId === pinned.sessionId ? [{ reference, status: "present", meta: pinned }] : [],
			),
		);
		await act(async () => useUiPreferencesStore.setState({ pinnedSessions: [pinned.sessionId] }));
		expect(show()).toEqual([pinned.cwd, ...previous]);
		const memory = { ...oldSession, sessionId: "memory-only", cwd: "/memory-only" };
		await act(async () => useSessionsStore.setState({ sessions: [memory] }));
		expect(show()).toEqual([memory.cwd, pinned.cwd, ...previous]);
		await act(async () => {
			api.querySessionProjects.mockResolvedValue(
				summary("3", [pinned.cwd, 200], [memory.cwd, 100], ["/b", 4], ["/d", 2]),
			);
			await useSessionCatalogStore.getState().loadProjects(LOCAL_ENVIRONMENT);
			useUiPreferencesStore.getState().unpin(pinned.sessionId);
		});
		expect(show()).toEqual([memory.cwd, pinned.cwd, ...previous]);
	} finally {
		await act(() => root.unmount());
		vi.useRealTimers();
	}
});
