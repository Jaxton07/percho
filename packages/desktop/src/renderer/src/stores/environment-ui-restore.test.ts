import { environmentEntityKey, LOCAL_ENVIRONMENT, parseEnvironmentUiState } from "@percho/shared";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { StoreApi } from "zustand";

const fixture = vi.hoisted(() => ({
	cleanup: [] as (() => void)[],
	reset: [] as (() => void)[],
	read: vi.fn(),
	readLegacy: vi.fn(),
	save: vi.fn(),
	loaded: vi.fn(),
	open: vi.fn(),
	switch: vi.fn(),
	load: vi.fn(),
	verify: vi.fn(),
}));
function trackStore<T>(store: StoreApi<T>): StoreApi<T> {
	const subscribe = store.subscribe;
	store.subscribe = (listener) => {
		const off = subscribe(listener);
		fixture.cleanup.push(off);
		return off;
	};
	fixture.reset.push(() => store.setState(store.getInitialState(), true));
	return store;
}
vi.mock("../api", () => ({
	getPi: () => ({
		loadEnvironmentUiState: fixture.read,
		loadUiState: fixture.readLegacy,
		saveEnvironmentUiState: fixture.save,
	}),
}));
vi.mock("../environment-api", () => ({
	getExecutionApi: () => ({
		getLoadedSessions: fixture.loaded,
		verifySessionCatalog: fixture.verify,
		getDailyDir: async () => null,
	}),
}));
vi.mock("./projects", async () => {
	const { create } = await import("zustand");
	return {
		useProjectsStore: trackStore(
			create((set) => ({
				addedProjects: ["/legacy"],
				allSessions: [],
				load: fixture.load,
				mergeKnownSessions: (sessions: unknown[]) => set({ allSessions: sessions }),
			})),
		),
	};
});
vi.mock("./ui-preferences", async () => {
	const { create } = await import("zustand");
	return {
		useUiPreferencesStore: trackStore(
			create((set) => ({
				unpin: (id: string) =>
					set((state: { pinnedSessions: string[] }) => ({
						pinnedSessions: state.pinnedSessions.filter((item) => item !== id),
					})),
				pinnedSessions: ["legacy"],
				pinnedProjects: ["/legacy"],
				expandedGroups: ["/legacy"],
				expandedGroupsTouched: false,
				lastCwd: "/legacy",
			})),
		),
	};
});
vi.mock("./session-workspace", async () => {
	const { create } = await import("zustand");
	return {
		isWorkspaceRecording: () => true,
		useSessionWorkspaceStore: trackStore(
			create((set) => ({
				members: [] as { file: string; sessionId: string }[],
				activeFile: null,
				recentFile: null,
				epoch: 0,
				hydrateFromSnapshot: (members: { file: string; sessionId: string }[]) => set({ members }),
				removeMember: (file: string) =>
					set((state: { members: { file: string; sessionId: string }[] }) => ({
						members: state.members.filter((item) => item.file !== file),
					})),
			})),
		),
	};
});
vi.mock("./sessions", async () => {
	const { create } = await import("zustand");
	return {
		useSessionsStore: trackStore(
			create(() => ({
				sessions: [],
				activeSessionId: null,
				openFromHistory: fixture.open,
				switchSession: fixture.switch,
			})),
		),
	};
});
vi.mock("./remote-connection", async () => {
	const { create } = await import("zustand");
	return { useRemoteConnectionStore: trackStore(create(() => ({ status: { state: "disconnected" } }))) };
});
const remote = { kind: "ssh", connectionId: "company", environmentId: "data" } as const;
const key = (value: string) => environmentEntityKey(remote, value);
const snapshot = () => ({
	version: 1,
	projects: ["/local", key("/remote")],
	pinnedSessions: [key("remote-id"), "local-id"],
	pinnedProjects: [key("/remote"), "/local"],
	expandedGroups: [],
	expandedGroupsTouched: true,
	lastCwd: key("/remote"),
	workspace: {
		members: [
			{ file: key("/remote/r.jsonl"), sessionId: key("remote-id") },
			{ file: "/local/l.jsonl", sessionId: "local-id" },
		],
		activeFile: key("/remote/r.jsonl"),
		recentFile: "/local/l.jsonl",
	},
	catalog: [
		{
			sessionId: key("remote-id"),
			sessionFile: key("/remote/r.jsonl"),
			cwd: key("/remote"),
			createdAt: 1,
			messageCount: 0,
			active: true,
			permissionMode: "fullAccess",
			secret: "must-not-persist",
		},
	],
});
beforeEach(() => {
	for (const off of fixture.cleanup.splice(0)) off();
	for (const reset of fixture.reset) reset();
	vi.resetModules();
	vi.clearAllMocks();
	fixture.read.mockResolvedValue(parseEnvironmentUiState(snapshot()));
	fixture.save.mockResolvedValue(undefined);
	fixture.load.mockResolvedValue(undefined);
	fixture.loaded.mockResolvedValue([]);
	fixture.verify.mockReset();
	fixture.verify.mockImplementation(async ({ references }) =>
		references.map((reference: unknown) => ({ reference, status: "unknown" })),
	);
});
async function stores() {
	return {
		projects: (await import("./projects")).useProjectsStore,
		prefs: (await import("./ui-preferences")).useUiPreferencesStore,
		workspace: (await import("./session-workspace")).useSessionWorkspaceStore,
		remote: (await import("./remote-connection")).useRemoteConnectionStore,
	};
}
describe("mixed navigation cold start", () => {
	it("does not convert or save after a failed read, and can retry", async () => {
		fixture.read.mockRejectedValueOnce(new Error("read failed"));
		const api = await import("./environment-ui-restore");
		await api.initEnvironmentUiState();
		await api.finishNavigationRestore();
		(await stores()).prefs.setState({ lastCwd: "/changed" });
		expect(fixture.save).not.toHaveBeenCalled();
		fixture.read.mockRejectedValueOnce(new Error("still unreadable"));
		await api.retryNavigationPersistence();
		expect(fixture.save).not.toHaveBeenCalled();
		await api.retryNavigationPersistence();
		expect((await stores()).projects.getState().addedProjects).toEqual(snapshot().projects);
		expect(fixture.save.mock.calls.at(-1)?.[0].state.projects).toEqual(snapshot().projects);
	});

	it("does not convert an unreadable legacy workspace into an empty mixed snapshot on retry", async () => {
		fixture.read.mockRejectedValueOnce(new Error("offline")).mockResolvedValue(null);
		fixture.readLegacy.mockRejectedValueOnce(new Error("legacy read failed"));
		const api = await import("./environment-ui-restore");
		const { useNavigationPersistenceStatus: status } = await import("./navigation-persistence-status");
		await api.initEnvironmentUiState();
		await api.retryNavigationPersistence();
		expect(fixture.save).not.toHaveBeenCalled();
		expect(status.getState().read).toBe("error");

		const file = "/legacy/preserved.jsonl";
		fixture.readLegacy.mockResolvedValueOnce({ sessionWorkspace: { files: [file] } });
		await api.retryNavigationPersistence();
		expect(fixture.save.mock.calls[0]?.[0].state.workspace.members).toEqual([{ file, sessionId: file }]);
		expect(status.getState().read).toBe("ready");
	});

	it("waits for the actual projection acknowledgement and retains pending after failure", async () => {
		const api = await import("./environment-ui-restore");
		await api.initEnvironmentUiState();
		await api.flushEnvironmentUiState();
		let reject!: (error: Error) => void;
		fixture.save.mockImplementationOnce(
			() =>
				new Promise<void>((_, fail) => {
					reject = fail;
				}),
		);
		let releaseNew!: () => void;
		let newStarted!: () => void;
		const started = new Promise<void>((resolve) => {
			newStarted = resolve;
		});
		fixture.save.mockImplementationOnce(
			() =>
				new Promise<void>((resolve) => {
					releaseNew = resolve;
					newStarted();
				}),
		);
		const s = await stores();
		s.prefs.setState({ lastCwd: "/first" });
		const first = api.flushEnvironmentUiState();
		s.prefs.setState({ lastCwd: "/second" });
		let settled = false;
		const second = api.flushEnvironmentUiState().then((value) => {
			settled = true;
			return value;
		});
		reject(new Error("save failed"));
		await expect(first).rejects.toThrow("save failed");
		await started;
		expect(settled).toBe(false);
		releaseNew();
		expect((await second).lastCwd).toBe("/second");
		expect(fixture.save.mock.calls.at(-1)?.[0].state.lastCwd).toBe("/second");
		expect(api.getLastSavedEnvironmentUiState()?.lastCwd).toBe("/second");
	});

	it("retains the actual old acknowledgement when a newer write fails, without reverting other UI state", async () => {
		const api = await import("./environment-ui-restore");
		await api.initEnvironmentUiState();
		await api.flushEnvironmentUiState();
		let release!: () => void;
		let reject!: (error: Error) => void;
		let started!: () => void;
		const secondStarted = new Promise<void>((resolve) => {
			started = resolve;
		});
		fixture.save.mockImplementationOnce(
			() =>
				new Promise<void>((resolve) => {
					release = resolve;
				}),
		);
		fixture.save.mockImplementationOnce(
			() =>
				new Promise<void>((_, fail) => {
					reject = fail;
					started();
				}),
		);
		const s = await stores();
		s.prefs.setState({ lastCwd: "/first" });
		const first = api.flushEnvironmentUiState();
		s.prefs.setState({ lastCwd: "/second", pinnedProjects: ["/other"] });
		const second = api.flushEnvironmentUiState();
		const failed = expect(second).rejects.toThrow("new save failed");
		release();
		await secondStarted;
		reject(new Error("new save failed"));
		await failed;
		expect((await first).lastCwd).toBe("/first");
		expect(api.getLastSavedEnvironmentUiState()?.lastCwd).toBe("/first");
		expect(s.prefs.getState().pinnedProjects).toEqual(["/other"]);
		expect((await api.flushEnvironmentUiState()).lastCwd).toBe("/second");
	});

	it("keeps a failed save visible during retry and never reloads navigation on write retry", async () => {
		const api = await import("./environment-ui-restore");
		const { useNavigationPersistenceStatus: status } = await import("./navigation-persistence-status");
		await api.initEnvironmentUiState();
		await api.flushEnvironmentUiState();
		fixture.save.mockRejectedValueOnce(new Error("not saved"));
		(await stores()).prefs.setState({ lastCwd: "/edited" });
		await expect(api.flushEnvironmentUiState()).rejects.toThrow("not saved");
		let acknowledge!: () => void;
		fixture.save.mockImplementationOnce(
			() =>
				new Promise<void>((resolve) => {
					acknowledge = resolve;
				}),
		);
		const retry = api.retryNavigationPersistence();
		expect(status.getState().saveError).toBe(true);
		acknowledge();
		await retry;
		expect(status.getState().saveError).toBe(false);
		expect(fixture.read).toHaveBeenCalledOnce();
		expect(api.getLastSavedEnvironmentUiState()?.lastCwd).toBe("/edited");
	});

	it("can retry after the native save throws synchronously", async () => {
		const api = await import("./environment-ui-restore");
		await api.initEnvironmentUiState();
		await api.flushEnvironmentUiState();
		fixture.save.mockImplementationOnce(() => {
			throw new Error("synchronous failure");
		});
		(await stores()).prefs.setState({ lastCwd: "/retry" });
		await expect(api.flushEnvironmentUiState()).rejects.toThrow("synchronous failure");
		expect((await api.flushEnvironmentUiState()).lastCwd).toBe("/retry");
	});
	it("returns the newer acknowledged snapshot rather than the earlier in-flight write", async () => {
		const api = await import("./environment-ui-restore");
		await api.initEnvironmentUiState();
		await api.flushEnvironmentUiState();
		let releaseFirst!: () => void;
		let releaseSecond!: () => void;
		let secondStarted!: () => void;
		const started = new Promise<void>((resolve) => {
			secondStarted = resolve;
		});
		fixture.save.mockImplementationOnce(
			() =>
				new Promise<void>((resolve) => {
					releaseFirst = resolve;
				}),
		);
		fixture.save.mockImplementationOnce(
			() =>
				new Promise<void>((resolve) => {
					releaseSecond = resolve;
					secondStarted();
				}),
		);
		const s = await stores();
		s.prefs.setState({ lastCwd: "/first" });
		const first = api.flushEnvironmentUiState();
		s.prefs.setState({ lastCwd: "/second" });
		let settled = false;
		const second = api.flushEnvironmentUiState().then((value) => {
			settled = true;
			return value;
		});
		releaseFirst();
		await started;
		expect(fixture.save.mock.calls.at(-1)?.[0].state.lastCwd).toBe("/second");
		expect(api.getLastSavedEnvironmentUiState()?.lastCwd).toBe("/first");
		expect(settled).toBe(false);
		releaseSecond();
		expect((await first).lastCwd).toBe("/second");
		expect((await second).lastCwd).toBe("/second");
	});

	it("persists newly learned retired directories without any unrelated store update", async () => {
		await (await import("./environment-ui-restore")).initEnvironmentUiState();
		fixture.save.mockClear();
		(await import("../lib/daily")).rememberDailyDirectory(key("/agent/daily"));
		expect(fixture.save.mock.calls.at(-1)?.[0].state.dailyDirs).toContain(key("/agent/daily"));
	});

	it("does not restore or persist a retired last directory, including late binding discovery", async () => {
		fixture.read.mockResolvedValue(parseEnvironmentUiState({ ...snapshot(), dailyDirs: [key("/remote")] }));
		await (await import("./environment-ui-restore")).initEnvironmentUiState();
		expect((await stores()).prefs.getState().lastCwd).toBeNull();
		expect(fixture.save.mock.calls.at(-1)?.[0].state.lastCwd).toBeNull();
	});

	it("clears a retired last directory learned after restoring navigation", async () => {
		await (await import("./environment-ui-restore")).initEnvironmentUiState();
		(await import("../lib/daily")).rememberDailyDirectory(key("/remote"));
		expect((await stores()).prefs.getState().lastCwd).toBeNull();
		expect(fixture.save.mock.calls.at(-1)?.[0].state.lastCwd).toBeNull();
	});
	it("does not confirm durability for an invalid navigation projection", async () => {
		await (await import("./environment-ui-restore")).initEnvironmentUiState();
		const member = { file: "/duplicate.jsonl", sessionId: "duplicate" };
		(await stores()).workspace.setState({ members: [member, member] });
		await expect((await import("../lib/daily")).flushDailyDirectories()).rejects.toThrow(
			"Invalid navigation preferences",
		);
	});

	it("does not clear a newer invalid navigation warning when an older write is acknowledged", async () => {
		const api = await import("./environment-ui-restore");
		const { useNavigationPersistenceStatus: status } = await import("./navigation-persistence-status");
		await api.initEnvironmentUiState();
		await api.flushEnvironmentUiState();
		let acknowledge!: () => void;
		fixture.save.mockImplementationOnce(
			() =>
				new Promise<void>((resolve) => {
					acknowledge = resolve;
				}),
		);
		const { projects } = await stores();
		projects.setState({ addedProjects: ["/valid"] });
		const valid = api.flushEnvironmentUiState();
		projects.setState({ addedProjects: [""] });
		acknowledge();
		await valid;
		expect(status.getState().saveError).toBe(true);
		projects.setState({ addedProjects: ["/valid"] });
		await api.flushEnvironmentUiState();
		expect(status.getState().saveError).toBe(false);
	});

	it("flushes learned classification through the existing writer before restart without a binding", async () => {
		await (await import("./environment-ui-restore")).initEnvironmentUiState();
		let release!: () => void;
		fixture.save.mockImplementationOnce(
			() =>
				new Promise<void>((resolve) => {
					release = resolve;
				}),
		);
		const daily = await import("../lib/daily");
		daily.rememberDailyDirectory(key("/binding-only/daily"));
		let flushed = false;
		const pending = daily.flushDailyDirectories().then(() => {
			flushed = true;
		});
		expect(flushed).toBe(false);
		release();
		await pending;
		const saved = fixture.save.mock.calls.at(-1)?.[0].state;
		expect(saved.dailyDirs).toContain(key("/binding-only/daily"));
		for (const off of fixture.cleanup.splice(0)) off();
		vi.resetModules();
		fixture.read.mockResolvedValue(saved);
		await (await import("./environment-ui-restore")).initEnvironmentUiState();
		expect((await import("../lib/daily")).isRetiredRemoteDailyCwd(key("/binding-only/daily"))).toBe(true);
	});

	it("retains retired remote classification in the existing navigation record across restart", async () => {
		fixture.read.mockResolvedValue(
			parseEnvironmentUiState({
				...snapshot(),
				dailyDirs: ["/local-daily", key("/old-daily")],
			}),
		);
		await (await import("./environment-ui-restore")).initEnvironmentUiState();
		const saved = fixture.save.mock.calls.at(-1)?.[0].state;
		expect(saved.dailyDirs).toEqual(["/local-daily", key("/old-daily")]);
		for (const off of fixture.cleanup.splice(0)) off();
		vi.resetModules();
		fixture.read.mockResolvedValue(saved);
		await (await import("./environment-ui-restore")).initEnvironmentUiState();
		const daily = await import("../lib/daily");
		expect(daily.isExcludedDailyCwd(key("/old-daily"))).toBe(true);
		expect(daily.getDailyDirCached(remote)).toBeNull();
		expect(daily.getDailyDirsCached()).toEqual(["/local-daily"]);
	});
	it("逐项未知保留成员，归档成员和置顶被裁剪，等待期间新增成员保留", async () => {
		let release!: (results: unknown[]) => void;
		fixture.verify.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					release = resolve;
				}),
		);
		const api = await import("./environment-ui-restore");
		await api.initEnvironmentUiState();
		const s = await stores();
		const extra = { file: "/local/new.jsonl", sessionId: "new" };
		s.workspace.setState({ members: [...s.workspace.getState().members, extra] });
		const reference = { sessionFile: key("/remote/r.jsonl"), sessionId: key("remote-id") };
		release([{ reference, status: "archived", meta: snapshot().catalog[0] }]);
		await vi.waitFor(() =>
			expect(s.workspace.getState().members).toEqual([snapshot().workspace.members[1], extra]),
		);
		expect(s.prefs.getState().pinnedSessions).toEqual(["local-id"]);
		expect(fixture.verify).toHaveBeenCalledTimes(2);
	});
	it("restores the single mixed order and explicit empty expansion, retaining offline references", async () => {
		const api = await import("./environment-ui-restore");
		await api.initEnvironmentUiState();
		const s = await stores();
		expect(s.workspace.getState().members.map((item) => item.file)).toEqual(
			snapshot().workspace.members.map((item) => item.file),
		);
		expect(s.prefs.getState().expandedGroups).toEqual([]);
		expect(s.prefs.getState().expandedGroupsTouched).toBe(true);
		expect(s.workspace.getState().activeFile).toBeNull();
		await Promise.resolve();
		expect(fixture.loaded).not.toHaveBeenCalled();
		expect(s.projects.getState().addedProjects).toContain(key("/remote"));
		const saved = fixture.save.mock.calls.at(-1)?.[0].state;
		expect(JSON.stringify(saved)).not.toContain("must-not-persist");
		expect(saved.catalog[0].active).toBe(false);
	});
	it("远端稍后连接也不会自动打开旧对话或改绑已有项目", async () => {
		const api = await import("./environment-ui-restore");
		await api.initEnvironmentUiState();
		const s = await stores();
		s.remote.setState({ status: { revision: 1, state: "connected", environment: remote } });
		await Promise.resolve();
		expect(fixture.loaded).not.toHaveBeenCalled();
		expect(fixture.open).not.toHaveBeenCalled();
		expect(fixture.switch).not.toHaveBeenCalled();
		s.remote.setState({
			status: { revision: 2, state: "connected", environment: { ...remote, environmentId: "replacement" } },
		});
		expect(s.projects.getState().addedProjects).toContain(key("/remote"));
	});
	it("远端仍存活的零消息会话保留为成员，不在启动时切入或请求历史", async () => {
		fixture.loaded.mockResolvedValue([{ meta: snapshot().catalog[0] }]);
		const api = await import("./environment-ui-restore");
		await api.initEnvironmentUiState();
		const s = await stores();
		s.remote.setState({ status: { revision: 1, state: "connected", environment: remote } });
		await Promise.resolve();
		expect(fixture.switch).not.toHaveBeenCalled();
		expect(fixture.loaded).not.toHaveBeenCalled();
		expect(fixture.open).not.toHaveBeenCalled();
		expect(s.workspace.getState().members).toEqual(snapshot().workspace.members);
		expect(s.workspace.getState().activeFile).toBeNull();
	});
	it("混合工作区中上次查看的是本机对话时也从空白页开始", async () => {
		const value = snapshot();
		value.workspace.activeFile = "/local/l.jsonl";
		fixture.read.mockResolvedValue(parseEnvironmentUiState(value));
		const api = await import("./environment-ui-restore");
		await api.initEnvironmentUiState();
		const s = await stores();
		expect(s.workspace.getState().members).toEqual(value.workspace.members);
		expect(s.workspace.getState().activeFile).toBeNull();
		expect(fixture.open).not.toHaveBeenCalled();
		expect(fixture.switch).not.toHaveBeenCalled();
	});
	it("does not publish an empty mixed authority before legacy restoration finishes", async () => {
		fixture.read.mockResolvedValue(null);
		const api = await import("./environment-ui-restore");
		await api.initEnvironmentUiState();
		const s = await stores();
		s.prefs.setState({ lastCwd: "/local" });
		expect(fixture.save).not.toHaveBeenCalled();
		s.workspace.setState({
			members: [{ file: "/legacy/a.jsonl", sessionId: "a" }],
			activeFile: "/legacy/a.jsonl",
		});
		await api.finishNavigationRestore();
		expect(fixture.save.mock.calls[0]?.[0].state.workspace.members[0].file).toBe("/legacy/a.jsonl");
	});
	it("serializes mixed order writes and keeps the last reorder while a save is pending", async () => {
		let release!: () => void;
		fixture.save.mockImplementationOnce(
			() =>
				new Promise<void>((resolve) => {
					release = resolve;
				}),
		);
		const api = await import("./environment-ui-restore");
		await api.initEnvironmentUiState();
		const s = await stores();
		const original = s.workspace.getState().members;
		s.workspace.setState({ members: [...original].reverse() });
		s.workspace.setState({ members: original });
		s.workspace.setState({ members: [...original].reverse() });
		expect(fixture.save).toHaveBeenCalledOnce();
		release();
		await vi.waitFor(() => expect(fixture.save).toHaveBeenCalledTimes(2));
		expect(
			fixture.save.mock.calls[1]?.[0].state.workspace.members.map((item: { file: string }) => item.file),
		).toEqual([...original].reverse().map((item) => item.file));
	});
	it("rejects corrupted and cross-environment references without treating them as local", () => {
		expect(
			parseEnvironmentUiState({
				...snapshot(),
				workspace: { ...snapshot().workspace, members: [{ file: "/local/a", sessionId: key("remote-id") }] },
			}),
		).toBeNull();
		expect(parseEnvironmentUiState({ version: 2 })).toBeNull();
		expect(parseEnvironmentUiState(null)).toBeNull();
		expect(
			parseEnvironmentUiState({
				...snapshot(),
				projects: [environmentEntityKey(LOCAL_ENVIRONMENT, "percho-env-v1:literal")],
			})?.projects,
		).toHaveLength(1);
	});
});

it("explicit retry clears an invalid-projection error after returning to the already saved state", async () => {
	const api = await import("./environment-ui-restore");
	await api.initEnvironmentUiState();
	await api.finishNavigationRestore();
	await api.flushEnvironmentUiState();
	const s = await stores(),
		before = [...s.projects.getState().addedProjects];
	s.projects.setState({ addedProjects: [""] });
	await expect(api.flushEnvironmentUiState()).rejects.toThrow();
	expect(
		(await import("./navigation-persistence-status")).useNavigationPersistenceStatus.getState().saveError,
	).toBe(true);
	s.projects.setState({ addedProjects: before });
	await api.flushEnvironmentUiState();
	expect(
		(await import("./navigation-persistence-status")).useNavigationPersistenceStatus.getState().saveError,
	).toBe(false);
});
