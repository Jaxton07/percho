import { type EnvironmentRef, environmentEntityKey, environmentKey, type SessionMeta } from "@percho/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** window.pi 的 mock：store 的 load 经 getPi() 访问（测试环境无 preload 注入） */
const piMock = vi.hoisted(() => ({
	querySessionProjects: vi.fn(),
	forEnvironment: vi.fn(),
	getDailyDir: vi.fn(() => Promise.resolve(null)),
	// 用户入口 openSession / deleteSession 会走这些 IPC（其余四件套的拉取见 sessions store）
	openSession: vi.fn(),
	deleteSession: vi.fn(() => Promise.resolve()),
	closeSession: vi.fn(() => Promise.resolve({ closed: true })),
	getSessionMessages: vi.fn(() => Promise.resolve([])),
	markSessionHistoryReady: vi.fn(() => Promise.resolve()),
	getLoadedSessions: vi.fn(async () => []),
	getFollowUpMessages: vi.fn(() => Promise.resolve([])),
	getTodos: vi.fn(() => Promise.resolve([])),
	getPermissionMode: vi.fn(() => Promise.resolve("default" as const)),
	saveUiState: vi.fn(() => Promise.resolve()),
}));
vi.mock("../api", () => ({
	getPi: () => ({
		...piMock,
		forEnvironment: (environment: { kind: string }) =>
			environment.kind === "local" ? piMock : piMock.forEnvironment(environment),
	}),
}));

import { getDailyDirCached, initDailyDir, rememberDailyDirectory, setDailyDirForTest } from "../lib/daily";
import { deriveSidebarNavigation } from "../lib/sidebar-groups";
import { deriveProjects, useProjectsStore } from "./projects";
import { useSessionCatalogStore } from "./session-catalog";
import { useSessionWorkspaceStore } from "./session-workspace";
import { useSessionsStore } from "./sessions";
import { useUiPreferencesStore } from "./ui-preferences";

function session(cwd: string, modifiedAt: number): SessionMeta {
	return {
		sessionId: `${cwd}-${modifiedAt}`,
		cwd,
		name: "s",
		createdAt: modifiedAt,
		modifiedAt,
		sessionFile: "",
		active: false,
		messageCount: 0,
	};
}

const DAILY = "/Users/test/.percho/daily";
const summary = (cwd: string, lastActive: number) => ({
	projects: [{ cwd, lastActive, sessionCount: 1, archivedCount: 0 }],
	revision: String(lastActive),
	complete: true,
	errors: 0,
});

describe("deriveProjects", () => {
	it.each([
		["C:\\Users\\LINGCOOL\\percho", "percho"],
		["D:\\TOOLS\\AI-Tools", "AI-Tools"],
		["D:\\Lingcool-Dev\\漫画\\", "漫画"],
		["C:/Users/LINGCOOL/percho/", "percho"],
		["\\\\server\\share\\project", "project"],
		["/Users/test/percho/", "percho"],
		["/", "/"],
		["C:\\", "C:"],
	])("历史与手动添加项目均只显示目录末级：%s", (cwd, name) => {
		for (const state of [
			{ allSessions: [session(cwd, 100)], addedProjects: [] },
			{ allSessions: [], addedProjects: [cwd] },
		]) {
			const projects = deriveProjects(state);
			expect(projects).toHaveLength(1);
			expect(projects[0]?.name).toBe(name);
			expect(projects[0]?.cwd).toBe(cwd);
		}
	});
	it("手动添加的按添加时间倒排（最新在前）", () => {
		const addedProjects = ["/a", "/b", "/c"];
		const out = deriveProjects({ allSessions: [], addedProjects });
		expect(out.map((p) => p.cwd)).toEqual(["/c", "/b", "/a"]);
		expect(out.map((p) => p.addedIndex)).toEqual([2, 1, 0]);
	});
	it("未手动添加的历史会话项目排在添加项之后，按最后活动倒序", () => {
		const addedProjects = ["/b"];
		const allSessions = [session("/a", 100), session("/c", 300), session("/b", 200)];
		const out = deriveProjects({ allSessions, addedProjects });
		expect(out.map((p) => p.cwd)).toEqual(["/b", "/c", "/a"]);
	});
	it("删除后再次添加的项目排到最新", () => {
		const out = deriveProjects({ allSessions: [], addedProjects: ["/b", "/a", "/b"] });
		expect(out.map((p) => p.cwd)).toEqual(["/b", "/a"]);
	});
	it("会话项目与添加项合并：已有条目补 addedIndex", () => {
		const addedProjects = ["/a", "/b"];
		const allSessions = [session("/a", 100), session("/c", 400)];
		const out = deriveProjects({ allSessions, addedProjects });
		expect(out.map((p) => p.cwd)).toEqual(["/b", "/a", "/c"]);
	});
});

describe("deriveProjects · 日常空间隔离", () => {
	afterEach(() => setDailyDirForTest(null));

	it("日常目录的会话不生成项目条目", () => {
		setDailyDirForTest(DAILY);
		const out = deriveProjects({ allSessions: [session(DAILY, 100), session("/a", 300)], addedProjects: [] });
		expect(out.map((p) => p.cwd)).toEqual(["/a"]);
	});
	it("日常目录被手动添加过也不生成项目条目", () => {
		setDailyDirForTest(DAILY);
		const out = deriveProjects({ allSessions: [], addedProjects: [DAILY, "/a"] });
		expect(out.map((p) => p.cwd)).toEqual(["/a"]);
	});
	it("日常目录未初始化（null）时不过滤任何项目", () => {
		const out = deriveProjects({ allSessions: [session(DAILY, 100), session("/a", 300)], addedProjects: [] });
		expect(out).toHaveLength(2);
	});
});

// ---------------------------------------------------------------------------
// 阶段 0 红测（spec sidebar-session-switch-stability D6、§5 项目 load）：
// 列表刷新 latest-wins —— 旧 load 响应（成功或失败）不得覆盖更新响应，也不得提前把 loading 置 false。
// 实现见 plan 阶段 3.3。
// ---------------------------------------------------------------------------

/** 手写 deferred：要精确控制两次 load 的返回顺序（旧后到 / 旧失败后到） */
function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (error: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

function ids(): string[] {
	return useProjectsStore.getState().allSessions.map((s) => s.sessionId);
}

/**
 * 会话目录写穿（2026-09-21 事故修复）：
 * 「左栏/顶栏行存在不存在」必须由目录 `allSessions` 决定，内存 `sessions` 只管运行态。
 * 事故链路：磁盘历史只在进新会话页时整表重拉（是旧账，必然早于新建出来的会话）→ 新会话只活在内存里 →
 * 内存策略（GC）卸载它 → 内存没了、旧账里也没有 → 行凭空消失；点「＋」重拉一次才回来。
 */
describe("会话目录写穿（存在性只依赖目录）", () => {
	function freshMeta(id: string, cwd: string): SessionMeta {
		// 后端 createSession 刚返回的 meta（0 消息：会话文件还没落盘，但路径已定）
		return {
			sessionId: id,
			cwd,
			name: "新会话",
			sessionFile: `${cwd}/${id}.jsonl`,
			active: true,
			messageCount: 0,
			createdAt: 500,
			modifiedAt: 500,
		};
	}

	beforeEach(() => {
		vi.clearAllMocks();
		useProjectsStore.setState({ allSessions: [], selectedCwd: null, search: "" });
		useSessionsStore.setState({ sessions: [], activeSessionId: null, cwd: null });
	});

	it("会话一进内存（新建/打开）就写进目录 —— 哪怕磁盘快照比它更旧", () => {
		useProjectsStore.setState({ allSessions: [session("/p", 100)] });
		useSessionsStore.setState({ sessions: [freshMeta("new-1", "/p")] });
		expect(ids()).toEqual(["/p-100", "new-1"]);
	});

	it("只补缺：磁盘已有的同 id 项不被内存 meta 覆盖（时间字段仍是磁盘权威值）", () => {
		useProjectsStore.setState({ allSessions: [session("/p", 100)] });
		const sameId = { ...freshMeta("/p-100", "/p"), createdAt: 999, modifiedAt: 999, name: "内存名" };
		useSessionsStore.setState({ sessions: [sameId] });
		expect(useProjectsStore.getState().allSessions).toHaveLength(1);
		expect(useProjectsStore.getState().allSessions[0]?.modifiedAt).toBe(100);
	});

	it("全量对账（load）不把内存里经手过的会话挤出目录", async () => {
		// 磁盘上一个都没有：0 消息会话还没会话文件，重拉必然拿不到它
		piMock.querySessionProjects.mockResolvedValue({ projects: [], revision: "1", complete: true, errors: 0 });
		useSessionsStore.setState({ sessions: [freshMeta("new-1", "/p")] });
		await useProjectsStore.getState().load();
		expect(ids()).toEqual(["new-1"]);
	});

	it("被内存策略卸载后目录仍有它：左栏行不消失", () => {
		// 1) 新建出来的会话进内存 → 写穿目录（此刻磁盘快照里没有它）
		useSessionsStore.setState({ sessions: [freshMeta("new-1", "/p")] });
		// 2) GC 卸载 = 从内存移除（closeSession 的清理路径）
		useSessionsStore.setState({ sessions: [] });
		// 3) 左栏派生照旧能渲染这一行（Sidebar 走的就是同一条装配路径）
		const nav = deriveSidebarNavigation({
			history: useProjectsStore.getState().allSessions,
			memory: [],
			addedProjects: [],
			search: "",
			activeCwd: null,
			pinnedSessions: ["new-1"],
			pinnedProjects: [],
			expandedGroups: ["/p"],
			expandedGroupsTouched: true,
		});
		const rows = nav.projects.flatMap((project) => project.sessions.map((row) => row.session.sessionId));
		expect(rows).toEqual(["new-1"]);
	});

	it("自动命名写回目录后，GC 卸载不会退回项目目录名", () => {
		const unnamed = { ...freshMeta("new-1", "/work/percho"), name: undefined };
		useSessionsStore.setState({ sessions: [unnamed] });

		// 对应 session_info_changed 的目录投影同步。
		useProjectsStore.getState().applySessionName("new-1", "用户第一条消息");
		useSessionsStore.setState({ sessions: [] });

		expect(useProjectsStore.getState().allSessions[0]?.name).toBe("用户第一条消息");
	});
});

describe("projects.load latest-wins（spec D6）", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		piMock.querySessionProjects.mockReset();
		useSessionCatalogStore.getState().clear();
		useProjectsStore.setState({
			allSessions: [],
			selectedCwd: null,
			search: "",
			loading: false,
			loaded: false,
		});
	});

	it("load A 后 load B，B 先返回、A 后返回：最终 store 是 B，loading=false", async () => {
		const a = deferred<ReturnType<typeof summary>>();
		const b = deferred<ReturnType<typeof summary>>();
		piMock.querySessionProjects
			.mockImplementationOnce(() => a.promise)
			.mockImplementationOnce(() => b.promise);

		const loadA = useProjectsStore.getState().load();
		const loadB = useProjectsStore.getState().load();
		b.resolve(summary("/p", 200));
		await loadB;
		a.resolve(summary("/p", 100));
		await loadA;

		expect(
			useSessionCatalogStore.getState().byEnvironment[environmentKey({ kind: "local" })]?.projects,
		).toEqual(summary("/p", 200));
		expect(useProjectsStore.getState().loading).toBe(false);
		expect(useProjectsStore.getState().loaded).toBe(true);
	});

	it("旧请求失败：不得覆盖新请求成功结果", async () => {
		const a = deferred<ReturnType<typeof summary>>();
		const b = deferred<ReturnType<typeof summary>>();
		piMock.querySessionProjects
			.mockImplementationOnce(() => a.promise)
			.mockImplementationOnce(() => b.promise);

		const loadA = useProjectsStore.getState().load();
		const loadB = useProjectsStore.getState().load();
		b.resolve(summary("/p", 300));
		await loadB;
		a.reject(new Error("boom"));
		await loadA;

		expect(
			useSessionCatalogStore.getState().byEnvironment[environmentKey({ kind: "local" })]?.projects,
		).toEqual(summary("/p", 300));
		expect(useProjectsStore.getState().loading).toBe(false);
	});

	it("旧请求先失败：不得提前把 loading 置 false（新请求仍在途）", async () => {
		const a = deferred<ReturnType<typeof summary>>();
		const b = deferred<ReturnType<typeof summary>>();
		piMock.querySessionProjects
			.mockImplementationOnce(() => a.promise)
			.mockImplementationOnce(() => b.promise);

		const loadA = useProjectsStore.getState().load();
		const loadB = useProjectsStore.getState().load();
		a.reject(new Error("boom"));
		await loadA;
		expect(useProjectsStore.getState().loading).toBe(true);

		b.resolve(summary("/p", 400));
		await loadB;
		expect(
			useSessionCatalogStore.getState().byEnvironment[environmentKey({ kind: "local" })]?.projects,
		).toEqual(summary("/p", 400));
		expect(useProjectsStore.getState().loading).toBe(false);
	});
});

// ---------------------------------------------------------------------------
// 临时会话工作区接线（阶段 2）：`openSession` 是**用户入口**（左栏行 / 顶栏胶囊），
// 点开的会话进工作区；只读子代理检视不进；删除会话顺带把成员移出。
// ---------------------------------------------------------------------------
describe("工作区接线 · projects", () => {
	const memberIds = () => useSessionWorkspaceStore.getState().members.map((m) => m.sessionId);
	const loaded = (id: string, file = `/tmp/${id}.jsonl`): SessionMeta => ({
		...session("/p", 1),
		sessionId: id,
		sessionFile: file,
		active: true,
	});

	beforeEach(() => {
		vi.clearAllMocks();
		piMock.querySessionProjects.mockReset();
		useSessionCatalogStore.getState().clear();
		piMock.openSession.mockReset();
		useSessionWorkspaceStore.setState({ members: [], activeFile: null, epoch: 0 });
		useProjectsStore.setState({
			allSessions: [],
			selectedCwd: null,
			search: "",
			loading: false,
			loaded: false,
		});
		useSessionsStore.setState({ sessions: [], activeSessionId: null, cwd: null, lastUsedAt: {} });
		useUiPreferencesStore.setState({
			barSessionsVisible: true,
			sessionRailEnabled: false,
			pinnedSessions: [],
		});
	});

	it("用户点未加载会话：加入工作区（插在当前成员右侧）并走按需打开", async () => {
		useSessionWorkspaceStore.getState().addMember({ file: "/tmp/m1.jsonl", sessionId: "m1" });
		piMock.openSession.mockResolvedValue(loaded("h1"));

		await useProjectsStore.getState().openSession(loaded("h1"));

		expect(memberIds()).toEqual(["m1", "h1"]);
		expect(useSessionsStore.getState().activeSessionId).toBe("h1");
		expect(piMock.openSession).toHaveBeenCalledWith({ filePath: "/tmp/h1.jsonl" });
	});

	it("打开失败（文件已删/后端拒绝）：不入工作区 —— 不留点不开的假胶囊，也不抢 activeFile", async () => {
		useSessionWorkspaceStore.getState().addMember({ file: "/tmp/m1.jsonl", sessionId: "m1" });
		piMock.openSession.mockRejectedValue(new Error("ENOENT"));

		await useProjectsStore.getState().openSession(loaded("gone"));

		expect(memberIds()).toEqual(["m1"]);
		expect(useSessionWorkspaceStore.getState().activeFile).toBe("/tmp/m1.jsonl");
		expect(useSessionsStore.getState().activeSessionId).toBeNull();
	});

	it("在途两个 open（A 先点、B 后点，A 迟到成功）：两条都入表且 A 在前；迟到者不抢 activeFile", async () => {
		useSessionWorkspaceStore.getState().addMember({ file: "/tmp/m0.jsonl", sessionId: "m0" });
		const a = deferred<SessionMeta>();
		const b = deferred<SessionMeta>();
		piMock.openSession.mockImplementation(({ filePath }: { filePath: string }) =>
			filePath === "/tmp/a.jsonl" ? a.promise : b.promise,
		);

		const openA = useProjectsStore.getState().openSession(loaded("a"));
		const openB = useProjectsStore.getState().openSession(loaded("b"));
		// B 先回：它就是当前（用户在看的那个）
		b.resolve(loaded("b"));
		await openB;
		expect(useSessionsStore.getState().activeSessionId).toBe("b");
		expect(memberIds()).toEqual(["m0", "b"]);

		// A 迟到：仍入表（用户确实点过它），落在点击时的锚点 m0 右侧，但不把当前拉过去
		a.resolve(loaded("a"));
		await openA;
		expect(memberIds()).toEqual(["m0", "a", "b"]);
		expect(useSessionsStore.getState().activeSessionId).toBe("b");
		expect(useSessionWorkspaceStore.getState().activeFile).toBe("/tmp/b.jsonl");
	});

	it("在途两个 open：先点的失败、后点的成功 → 只留后点那条", async () => {
		useSessionWorkspaceStore.getState().addMember({ file: "/tmp/m0.jsonl", sessionId: "m0" });
		const a = deferred<SessionMeta>();
		piMock.openSession.mockImplementation(({ filePath }: { filePath: string }) =>
			filePath === "/tmp/a.jsonl" ? a.promise : Promise.resolve(loaded("b")),
		);

		const openA = useProjectsStore.getState().openSession(loaded("a"));
		await useProjectsStore.getState().openSession(loaded("b"));
		a.reject(new Error("ENOENT"));
		await openA;

		expect(memberIds()).toEqual(["m0", "b"]);
		expect(useSessionsStore.getState().activeSessionId).toBe("b");
	});

	describe("目录 latest-wins（adoptCatalog 参与排号）", () => {
		it("在飞的旧 load 晚回：不得把恢复采纳的新快照盖回去", async () => {
			const stale = deferred<ReturnType<typeof summary>>();
			piMock.querySessionProjects.mockImplementation(() => stale.promise);
			const loading = useProjectsStore.getState().load();

			// 启动恢复链自己读到一份新快照并采纳
			useProjectsStore.getState().adoptCatalog([loaded("fresh")]);
			expect(useProjectsStore.getState().allSessions.map((s) => s.sessionId)).toEqual(["fresh"]);

			stale.resolve(summary("/stale", 1));
			await loading;
			expect(useProjectsStore.getState().allSessions.map((s) => s.sessionId)).toEqual(["fresh"]);
		});

		it("采纳之后的 load 仍能生效（后发起的请求序号更大）", async () => {
			useProjectsStore.getState().adoptCatalog([loaded("old")]);
			piMock.querySessionProjects.mockResolvedValue(summary("/newer", 2));

			await useProjectsStore.getState().load();

			expect(useProjectsStore.getState().allSessions.map((s) => s.sessionId)).toEqual(["old"]);
			expect(
				useSessionCatalogStore.getState().byEnvironment[environmentKey({ kind: "local" })]?.projects,
			).toEqual(summary("/newer", 2));
		});
	});

	it("用户点已加载会话：切过去 + 只激活（不动已有顺序）", () => {
		useSessionsStore.setState({ sessions: [loaded("m1"), loaded("m2")], activeSessionId: null });
		useSessionWorkspaceStore.getState().addMember({ file: "/tmp/m1.jsonl", sessionId: "m1" });
		useSessionWorkspaceStore.getState().addMember({ file: "/tmp/m2.jsonl", sessionId: "m2" });

		void useProjectsStore.getState().openSession(loaded("m1"));

		expect(memberIds()).toEqual(["m1", "m2"]);
		expect(useSessionsStore.getState().activeSessionId).toBe("m1");
		expect(piMock.openSession).not.toHaveBeenCalled();
	});

	it("只读子代理检视：不进工作区（与左栏、胶囊同一道判据）", async () => {
		piMock.openSession.mockResolvedValue({ ...loaded("sub-1"), readOnly: true });

		await useProjectsStore.getState().openSession({ ...loaded("sub-1"), readOnly: true });

		expect(memberIds()).toEqual([]);
	});

	it("×（移出工作区）不调后端、不改置顶：关会话/删除/取消置顶都不是它的事", () => {
		useSessionWorkspaceStore.getState().addMember({ file: "/tmp/m1.jsonl", sessionId: "m1" });
		useUiPreferencesStore.setState({ pinnedSessions: ["m1"] });

		useSessionWorkspaceStore.getState().removeMember("m1");

		expect(memberIds()).toEqual([]);
		expect(piMock.closeSession).not.toHaveBeenCalled();
		expect(piMock.deleteSession).not.toHaveBeenCalled();
		expect(useUiPreferencesStore.getState().pinnedSessions).toEqual(["m1"]);
	});

	it("删除会话：顺带移出工作区成员（关会话/卸载不清，只有删除清）", async () => {
		useSessionWorkspaceStore.getState().addMember({ file: "/tmp/m1.jsonl", sessionId: "m1" });
		useSessionWorkspaceStore.getState().addMember({ file: "/tmp/m2.jsonl", sessionId: "m2" });

		await useProjectsStore.getState().deleteSession(loaded("m1"));

		expect(memberIds()).toEqual(["m2"]);
		expect(piMock.deleteSession).toHaveBeenCalledWith({ sessionId: "m1", sessionFile: "/tmp/m1.jsonl" });
	});
});

describe("environment catalog isolation", () => {
	const remote: EnvironmentRef = { kind: "ssh", connectionId: "company", environmentId: "data" };
	const key = (id: string) => environmentEntityKey(remote, id);
	beforeEach(() => {
		useSessionsStore.setState({ sessions: [], activeSessionId: null });
		useProjectsStore.setState({ allSessions: [], addedProjects: [], selectedCwd: null, catalogs: {} });
	});
	afterEach(() => {
		setDailyDirForTest(null, remote);
		setDailyDirForTest(null);
	});
	it("interleaved remote refresh preserves local snapshot and failed remote refresh preserves its last good snapshot", async () => {
		let complete!: (value: ReturnType<typeof summary>) => void;
		const listRemote = vi.fn(
			() =>
				new Promise<ReturnType<typeof summary>>((resolve) => {
					complete = resolve;
				}),
		);
		piMock.forEnvironment.mockReturnValue({
			querySessionProjects: listRemote,
			getDailyDir: async () => "/daily",
		});
		const store = useProjectsStore.getState();
		const pending = store.load(remote);
		store.adoptCatalog([session("/same", 10)]);
		expect(useProjectsStore.getState().loading).toBe(false);
		expect(useProjectsStore.getState().catalogs[environmentKey(remote)]?.loading).toBe(true);
		complete(summary("/same", 10));
		await pending;
		expect(useProjectsStore.getState().allSessions.map((s) => s.cwd)).toEqual(["/same"]);
		expect(useSessionCatalogStore.getState().byEnvironment[environmentKey(remote)]?.projects).toEqual(
			summary(key("/same"), 10),
		);
		listRemote.mockRejectedValueOnce(new Error("offline"));
		await store.load(remote);
		expect(useProjectsStore.getState().allSessions).toHaveLength(1);
		expect(useSessionCatalogStore.getState().byEnvironment[environmentKey(remote)]?.projects).toEqual(
			summary(key("/same"), 10),
		);
		expect(useProjectsStore.getState().selectedCwd).toBe("/same");
		expect(useProjectsStore.getState().catalogs[environmentKey(remote)]?.failed).toBe(true);
	});
	it("never requests a remote daily directory", async () => {
		piMock.forEnvironment.mockClear();
		expect(await initDailyDir(remote)).toBeNull();
		expect(getDailyDirCached(remote)).toBeNull();
		expect(piMock.forEnvironment).not.toHaveBeenCalled();
	});
	it("hides legacy remote daily spaces without hiding ordinary same-name projects", () => {
		setDailyDirForTest("/daily");
		rememberDailyDirectory(key("/daily"));
		const local = session("/daily", 1);
		const remoteSession = { ...local, sessionId: key(local.sessionId), cwd: key("/daily") };
		const data = deriveSidebarNavigation({
			history: [local, remoteSession],
			memory: [],
			addedProjects: [key("/daily"), key("/other/daily")],
			search: "",
			activeCwd: key("/daily"),
			pinnedSessions: [],
			pinnedProjects: [],
			expandedGroups: [],
			expandedGroupsTouched: false,
		});
		expect(data.projects.map((p) => p.cwd)).toEqual([key("/other/daily")]);
		expect(getDailyDirCached(remote)).toBeNull();
		expect(data.dailies.map((g) => [g.cwd, g.expanded, g.sessions[0]?.session.sessionId])).toEqual([
			["/daily", false, local.sessionId],
		]);
	});
});
