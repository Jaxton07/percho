// @vitest-environment happy-dom
import { environmentEntityKey, type SessionCatalogPage, type SessionMeta } from "@percho/shared";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { registerEnvironment } from "../../environment-registry";
import { setDailyDirForTest } from "../../lib/daily";
import { useProjectVisibilityStore } from "../../stores/project-visibility";
import { useProjectsStore } from "../../stores/projects";
import { useRemoteConnectionStore } from "../../stores/remote-connection";
import { useSessionCatalogStore } from "../../stores/session-catalog";
import { useSessionsStore } from "../../stores/sessions";
import { useSessionSearch } from "./use-session-search";

vi.hoisted(() => vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {} }));
const api = vi.hoisted(() => ({
	querySessionCatalog: vi.fn(),
	querySessionProjects: vi.fn(),
	onSessionCatalogChanged: vi.fn(),
}));
vi.mock("../../environment-api", () => ({ getExecutionApi: () => api }));
vi.mock("../../api", () => ({ getPi: () => api }));
const remote = { kind: "ssh", connectionId: "host", environmentId: "remote" } as const;
const meta = (id: string, patch: Partial<SessionMeta> = {}): SessionMeta => ({
	sessionId: id,
	cwd: "/p",
	name: id,
	sessionFile: id,
	active: false,
	messageCount: 1,
	createdAt: 1,
	...patch,
});
const page = (sessions: SessionMeta[], nextCursor?: string): SessionCatalogPage => ({
	sessions,
	revision: "1",
	complete: true,
	errors: 0,
	nextCursor,
});
function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((r) => {
		resolve = r;
	});
	return { promise, resolve };
}
let root: Root;
let host: HTMLDivElement;
let result: ReturnType<typeof useSessionSearch>;
let unregister: (() => void) | undefined;
function View({ search }: { search: string }) {
	result = useSessionSearch(search);
	return null;
}
async function render(search: string) {
	await act(async () => {
		root.render(<View search={search} />);
	});
}
beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	vi.resetAllMocks();
	useProjectVisibilityStore.setState({ hiddenProjects: [] });
	useSessionCatalogStore.getState().clear();
	useProjectsStore.setState({ allSessions: [] });
	useSessionsStore.setState({ sessions: [] });
	useRemoteConnectionStore.setState({
		status: { revision: 1, state: "disconnected" },
		catalog: { epoch: "search-test", revision: 0, records: [], lastSuccessfulConnectionId: null },
	});
	api.onSessionCatalogChanged.mockReturnValue(() => {});
	api.querySessionProjects.mockResolvedValue({ projects: [], revision: "1", complete: true, errors: 0 });
	api.querySessionCatalog.mockResolvedValue(page([]));
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
});
afterEach(async () => {
	await act(() => root.unmount());
	unregister?.();
	unregister = undefined;
	setDailyDirForTest(null, remote);
	host.remove();
});

it("keeps local and B search results and pagination when A disconnects", async () => {
	const second = { kind: "ssh", connectionId: "second", environmentId: "remote" } as const;
	const a = {
		state: "connected",
		epoch: "search-test",
		generation: 1,
		revision: 2,
		connectionId: remote.connectionId,
		environment: remote,
	} as const;
	const b = { ...a, connectionId: second.connectionId, environment: second };
	unregister = registerEnvironment(remote);
	const unregisterSecond = registerEnvironment(second);
	try {
		useRemoteConnectionStore.setState({ status: { ...b, connections: { host: a, second: b } } });
		api.querySessionCatalog
			.mockResolvedValueOnce(page([meta("local")]))
			.mockResolvedValueOnce(page([meta(environmentEntityKey(remote, "A"))]))
			.mockResolvedValueOnce(page([meta(environmentEntityKey(second, "B"))], "second-page"));
		await render("");
		expect(result.items).toHaveLength(3);
		expect(result.hasMore).toBe(true);
		await act(async () =>
			useRemoteConnectionStore.setState({
				status: {
					...a,
					revision: 3,
					state: "reconnecting",
					connections: { host: { ...a, state: "reconnecting" }, second: b },
				},
			}),
		);
		expect(api.querySessionCatalog).toHaveBeenCalledTimes(3);
		expect(result.items.map(({ session }) => session.sessionId)).toEqual(
			expect.arrayContaining(["local", environmentEntityKey(second, "B")]),
		);
		expect(result.hasMore).toBe(true);
	} finally {
		await act(() => unregisterSecond());
	}
});

it("filters exact project identities across online, memory and offline results and restores them", async () => {
	const remoteCwd = environmentEntityKey(remote, "/p");
	const remoteItem = meta(environmentEntityKey(remote, "remote-id"), {
		cwd: remoteCwd,
		name: "needle remote",
	});
	api.querySessionCatalog.mockResolvedValue(
		page([
			meta("online-id", { name: "needle online" }),
			meta("neighbor", { cwd: "/p/sub", name: "needle neighbor" }),
		]),
	);
	useSessionsStore.setState({ sessions: [meta("memory-id", { active: true, name: "needle memory" })] });
	useProjectsStore.setState({ allSessions: [remoteItem] });
	useProjectVisibilityStore.setState({ hiddenProjects: ["/p"] });
	await render("");
	expect(result.items.map((x) => x.session.sessionId).sort()).toEqual(
		[remoteItem.sessionId, "neighbor"].sort(),
	);
	await render("needle");
	expect(result.items.map((x) => x.session.sessionId).sort()).toEqual(
		[remoteItem.sessionId, "neighbor"].sort(),
	);
	await render("online-id");
	expect(result.items).toHaveLength(0);
	await act(async () => useProjectVisibilityStore.setState({ hiddenProjects: [] }));
	expect(result.items.map((x) => x.session.sessionId)).toEqual(["online-id"]);
});

it("filters before the cached window and keeps late pages hidden", async () => {
	const late = deferred<SessionCatalogPage>();
	api.querySessionCatalog.mockReturnValueOnce(late.promise);
	useProjectsStore.setState({
		allSessions: Array.from({ length: 45 }, (_, i) =>
			meta(environmentEntityKey(remote, `cache-${i}`), {
				cwd: environmentEntityKey(remote, i < 25 ? "/hidden" : "/visible"),
				modifiedAt: 100 - i,
			}),
		),
	});
	await render("");
	await act(async () =>
		useProjectVisibilityStore.setState({ hiddenProjects: ["/p", environmentEntityKey(remote, "/hidden")] }),
	);
	await act(async () => {
		late.resolve(page([meta("late")], "next"));
		await late.promise;
	});
	expect(result.items).toHaveLength(20);
	expect(result.items.every((x) => x.session.cwd === environmentEntityKey(remote, "/visible"))).toBe(true);
	expect(result.hasMore).toBe(true);
});

it("filters subsequent pages and retry responses without automatically scanning", async () => {
	const next = deferred<SessionCatalogPage>();
	api.querySessionCatalog
		.mockResolvedValueOnce(page([meta("first")], "cursor"))
		.mockReturnValueOnce(next.promise)
		.mockResolvedValueOnce(page([meta("retry-hidden"), meta("retry-visible", { cwd: "/other" })]));
	await render("");
	await act(async () => {
		result.loadMore();
	});
	await act(async () => useProjectVisibilityStore.setState({ hiddenProjects: ["/p"] }));
	await act(async () => {
		next.resolve(page([meta("next-hidden"), meta("next-visible", { cwd: "/other" })]));
		await next.promise;
	});
	expect(result.items.map((x) => x.session.sessionId)).toEqual(["next-visible"]);
	expect(api.querySessionCatalog).toHaveBeenCalledTimes(2);
	await act(async () => result.retry());
	expect(result.items.map((x) => x.session.sessionId)).toEqual(["retry-visible"]);
});

it("allows manual continuation across empty filtered pages without automatic queries", async () => {
	useProjectVisibilityStore.setState({ hiddenProjects: ["/p"] });
	api.querySessionCatalog
		.mockResolvedValueOnce(page([meta("hidden")], "first"))
		.mockResolvedValueOnce(page([meta("also hidden")], "second"))
		.mockResolvedValueOnce(page([meta("visible", { cwd: "/other" })]));
	await render("");
	expect(result.items).toEqual([]);
	expect(result.hasMore).toBe(true);
	expect(api.querySessionCatalog).toHaveBeenCalledTimes(1);
	await act(() => result.loadMore());
	expect(result.items).toEqual([]);
	expect(result.hasMore).toBe(true);
	expect(api.querySessionCatalog).toHaveBeenLastCalledWith({
		query: expect.objectContaining({ cursor: "first" }),
	});
	await act(() => result.loadMore());
	expect(result.items.map((item) => item.session.name)).toEqual(["visible"]);
	expect(result.hasMore).toBe(false);
});

it("does not count hidden cached entries toward either visible window", async () => {
	useProjectsStore.setState({
		allSessions: Array.from({ length: 65 }, (_, i) =>
			meta(environmentEntityKey(remote, `entry-${i}`), {
				cwd: environmentEntityKey(remote, i < 20 ? "/hidden" : "/visible"),
				modifiedAt: 100 - i,
			}),
		),
	});
	useProjectVisibilityStore.setState({ hiddenProjects: [environmentEntityKey(remote, "/hidden")] });
	await render("");
	expect(result.items).toHaveLength(20);
	expect(result.hasMore).toBe(true);
	await act(async () => result.loadMore());
	expect(result.items).toHaveLength(40);
});

it("marks known bound offline environments partial even without cached sessions", async () => {
	useRemoteConnectionStore.setState({
		catalog: {
			epoch: "search-test",
			revision: 1,
			lastSuccessfulConnectionId: null,
			records: [
				{
					connectionId: remote.connectionId,
					alias: "bound offline",
					revision: 1,
					binding: { environmentId: remote.environmentId, uid: 1000, canonicalAgentDir: "/agent" },
				},
			],
		},
	});
	await render("absent");
	expect(result.items).toHaveLength(0);
	expect(result.partial).toBe(true);
	expect(api.querySessionCatalog).toHaveBeenCalledTimes(1);
});

it("discards late searches and releases their pages", async () => {
	const old = deferred<SessionCatalogPage>();
	const fresh = deferred<SessionCatalogPage>();
	api.querySessionCatalog.mockReturnValueOnce(old.promise).mockReturnValueOnce(fresh.promise);
	await render("old");
	await render("new");
	await act(async () => {
		fresh.resolve(page([meta("new")]));
		await fresh.promise;
	});
	await act(async () => {
		old.resolve(page([meta("old")]));
		await old.promise;
	});
	expect(result.items.map((x) => x.session.sessionId)).toEqual(["new"]);
	expect(Object.keys(useSessionCatalogStore.getState().byEnvironment.local?.pages ?? {})).toHaveLength(1);
});
it("searches offline cache without matching encoded identity, and filters hidden sessions", async () => {
	unregister = registerEnvironment(remote);
	const scoped = (id: string, cwd = "/p") =>
		meta(environmentEntityKey(remote, id), {
			name: id,
			cwd: environmentEntityKey(remote, cwd),
			sessionFile: environmentEntityKey(remote, id),
		});
	setDailyDirForTest(environmentEntityKey(remote, "/daily"), remote);
	useProjectsStore.setState({
		allSessions: [
			scoped("cached"),
			scoped("retired", "/daily/sub"),
			meta("archived", { archivedAt: 10 }),
			meta("readonly", { readOnly: true }),
		],
	});
	await render("");
	expect(result.items.map((x) => x.session.sessionId)).toEqual([environmentEntityKey(remote, "cached")]);
	expect(result.items[0]?.offline).toBe(true);
	expect(result.partial).toBe(true);
	await render("host");
	expect(result.items).toEqual([]);
});
it("prefers the online page over cached metadata and only supplements active memory", async () => {
	api.querySessionCatalog.mockResolvedValue(
		page([meta("one", { name: "authoritative", modifiedAt: 20 }), meta("hidden", { archivedAt: 2 })]),
	);
	useProjectsStore.setState({ allSessions: [meta("stale"), meta("one", { name: "stale" })] });
	useSessionsStore.setState({
		sessions: [
			meta("one", { active: true, name: "memory" }),
			meta("hidden", { active: true }),
			meta("active", { active: true, modifiedAt: 30 }),
		],
	});
	await render("");
	expect(result.items.map((item) => item.session.name)).toEqual(["active", "authoritative"]);
});
it("does not treat an empty snapshot while scanning as a complete search", async () => {
	api.querySessionCatalog.mockResolvedValueOnce({
		...page([]),
		scan: { id: "scan", startedAt: 1 },
	});
	await render("absent");
	expect(result.items).toEqual([]);
	expect(result.partial).toBe(true);
	expect(api.querySessionCatalog).toHaveBeenCalledTimes(1);
});

it("reports a failed source and retries it", async () => {
	api.querySessionCatalog
		.mockRejectedValueOnce(new Error("offline"))
		.mockResolvedValueOnce(page([meta("recovered")]));
	await render("");
	expect(result.partial).toBe(true);
	await act(async () => {
		result.retry();
	});
	expect(result.partial).toBe(false);
	expect(result.items.map((item) => item.session.sessionId)).toEqual(["recovered"]);
});
it("does not accept a response from before close and reopen", async () => {
	const old = deferred<SessionCatalogPage>();
	api.querySessionCatalog.mockReturnValueOnce(old.promise).mockResolvedValueOnce(page([meta("fresh")]));
	await render("");
	await act(async () => {
		root.render(null);
	});
	await render("");
	await act(async () => {
		old.resolve(page([meta("old")]));
		await old.promise;
	});
	expect(result.items.map((item) => item.session.sessionId)).toEqual(["fresh"]);
});
it("discards a remote response from an earlier connection", async () => {
	unregister = registerEnvironment(remote);
	const old = deferred<SessionCatalogPage>();
	api.querySessionCatalog
		.mockResolvedValueOnce(page([]))
		.mockReturnValueOnce(old.promise)
		.mockResolvedValue(page([]));
	useRemoteConnectionStore.setState({
		status: { revision: 2, state: "connected", environment: remote, generation: 1 },
	});
	await render("");
	await act(async () => {
		useRemoteConnectionStore.setState({
			status: { revision: 3, state: "connected", environment: remote, generation: 2 },
		});
	});
	await act(async () => {
		old.resolve(page([meta("late")]));
		await old.promise;
	});
	expect(result.items).toEqual([]);
});
it("windows offline cache results and can reveal more without a remote request", async () => {
	const items = Array.from({ length: 45 }, (_, index) =>
		meta(environmentEntityKey(remote, `cached-${index}`), {
			name: `cached-${index}`,
			cwd: environmentEntityKey(remote, "/p"),
			sessionFile: environmentEntityKey(remote, `file-${index}`),
			modifiedAt: index,
		}),
	);
	useProjectsStore.setState({ allSessions: items });
	await render("cached");
	expect(result.items).toHaveLength(20);
	expect(result.hasMore).toBe(true);
	const requests = api.querySessionCatalog.mock.calls.length;
	await act(async () => {
		result.loadMore();
	});
	expect(result.items).toHaveLength(40);
	expect(api.querySessionCatalog).toHaveBeenCalledTimes(requests);
	await render("cached-44");
	expect(result.items).toHaveLength(1);
});
it("uses fresh offline memory metadata before duplicate stale cached titles", async () => {
	const id = environmentEntityKey(remote, "same"),
		file = environmentEntityKey(remote, "/same.jsonl");
	useProjectsStore.setState({ allSessions: [meta(id, { sessionFile: file, name: "old", modifiedAt: 1 })] });
	useSessionsStore.setState({
		sessions: [meta(id, { sessionFile: file, name: "new title", modifiedAt: 2 })],
	});
	await render("new title");
	expect(result.items.map((item) => item.session.name)).toEqual(["new title"]);
});

it("keeps same raw IDs in different environments distinct and leaves sidebar filtering unchanged", async () => {
	unregister = registerEnvironment(remote);
	useRemoteConnectionStore.setState({ status: { revision: 2, state: "connected", environment: remote } });
	useProjectsStore.setState({ search: "sidebar untouched" });
	api.querySessionCatalog.mockResolvedValueOnce(page([meta("same")])).mockResolvedValueOnce(
		page([
			meta(environmentEntityKey(remote, "same"), {
				cwd: environmentEntityKey(remote, "/p"),
				sessionFile: environmentEntityKey(remote, "same"),
			}),
		]),
	);
	await render("same");
	expect(result.items).toHaveLength(2);
	expect(useProjectsStore.getState().search).toBe("sidebar untouched");
});

it("loads each online environment fairly and appends each available cursor", async () => {
	unregister = registerEnvironment(remote);
	useRemoteConnectionStore.setState({ status: { revision: 2, state: "connected", environment: remote } });
	api.querySessionCatalog.mockImplementation(async ({ query }) =>
		page(
			[
				meta(
					query.cursor
						? `next-${api.querySessionCatalog.mock.calls.length}`
						: `first-${api.querySessionCatalog.mock.calls.length}`,
				),
			],
			query.cursor ? undefined : "next",
		),
	);
	await render("");
	expect(api.querySessionCatalog).toHaveBeenCalledTimes(2);
	expect(result.hasMore).toBe(true);
	await act(async () => {
		result.loadMore();
	});
	expect(api.querySessionCatalog).toHaveBeenCalledTimes(4);
	expect(result.hasMore).toBe(false);
});
