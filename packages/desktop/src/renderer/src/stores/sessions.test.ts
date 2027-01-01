import type { PendingMessage } from "@percho/shared";
import {
	composerDocumentFromText,
	emptyTranscript,
	environmentEntityKey,
	environmentKey,
	LOCAL_ENVIRONMENT,
	messagesToUIMessages,
	type SessionBaseline,
	type SessionEvent,
	type SessionMeta,
} from "@percho/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { subscribeImageInvalidation } from "../components/chat/history-image/image-invalidation";

it("模型告警刷新只更新所属环境", () => {
	const remote = { kind: "ssh" as const, connectionId: "diagnostic-remote", environmentId: "private" };
	const local = {
		sessionId: "diagnostic-local",
		cwd: "/project",
		active: true,
		messageCount: 0,
		createdAt: 1,
		modelDiagnostic: "old",
	};
	const other = { ...local, sessionId: environmentEntityKey(remote, "other") };
	useSessionsStore.setState({ sessions: [local, other] });
	useSessionsStore.getState().setModelDiagnostic(
		{ kind: "local" },
		null,
		new Map([
			[local.sessionId, undefined],
			[other.sessionId, undefined],
		]),
	);
	expect(useSessionsStore.getState().sessions.map((meta) => meta.modelDiagnostic)).toEqual([null, "old"]);
});

/** window.pi 的 mock：sessions store 经 getPi() 访问，测试环境无 preload 注入 */
const piMock = vi.hoisted(() => ({
	createSession: vi.fn(),
	// 默认「后端同意关」；拒绝语义（agent 在跑）见 closeSession 的守卫用例
	closeSession: vi.fn(() => Promise.resolve({ closed: true })),
	setModel: vi.fn(),
	setThinkingLevel: vi.fn(),
	saveUiState: vi.fn(() => Promise.resolve()),
	pickDirectory: vi.fn(),
	ensureProjectTrust: vi.fn(() => Promise.resolve(true)),
	openSession: vi.fn(),
	forkSession: vi.fn(),
	recallMessage: vi.fn(),
	getSessionMessages: vi.fn((_args?: { sessionId: string }) => Promise.resolve([])),
	getSessionBaseline: vi.fn(),
	setViewedSubagent: vi.fn(async () => {}),
	markSessionHistoryReady: vi.fn(() => Promise.resolve()),
	getLoadedSessions: vi.fn(),
	getPendingInteractions: vi.fn(async () => ({ revision: 1, permissions: [], dialogs: [], trust: [] })),
	getFollowUpMessages: vi.fn((_args?: { sessionId: string }) => Promise.resolve([])),
	getTodos: vi.fn((_args?: { sessionId: string }) => Promise.resolve([])),
	getPermissionMode: vi.fn((_args?: { sessionId: string }) => Promise.resolve("default" as const)),
	setPermissionMode: vi.fn(() => Promise.resolve()),
	// loadModels 的输入（阶段 0 的 draft 默认模型补齐用例）：无类型 mock，用例内 mockImplementation 喂数据
	listModels: vi.fn(),
	loadUiState: vi.fn(),
}));
vi.mock("../api", () => ({
	getPi: () =>
		Object.assign(piMock, {
			forEnvironment: (environment: { kind: string }) => {
				if (
					environment.kind !== "local" &&
					(environment as { connectionId?: string }).connectionId !== "compaction-snapshot"
				)
					throw new Error("Unexpected remote fixture");
				return piMock;
			},
		}),
}));

import { selectActiveCwd } from "../lib/active-cwd";
import { setDailyDirForTest } from "../lib/daily";
import { useChannelNavigation } from "./channel-navigation";
import { NEW_SESSION_DRAFT_KEY, useDraftStore } from "./drafts";
import {
	acceptSessionEvent,
	beginSessionBaseline,
	finishSessionBaseline,
	pauseEnvironmentEvents,
	resumeEnvironmentEvents,
} from "./session-event-boundary";
import {
	clearSessionHistory,
	finishSessionHistory,
	isHistoryReady,
	retrySessionHistory,
} from "./session-history";
import { resolveWorkspaceSessions, useSessionWorkspaceStore } from "./session-workspace";
import {
	invalidateEnvironmentSessions,
	partitionSessionsByPin,
	synchronizeEnvironmentSessions,
	useSessionsStore,
} from "./sessions";
import { useToastsStore } from "./toasts";
import { useTranscriptStore } from "./transcript";
import { useUiPreferencesStore } from "./ui-preferences";

/** 测试夹具：造一条待发送项（身份只要求在本用例内可区分）。 */
const pending = (text: string): PendingMessage => ({ id: text, kind: "queue", text, images: [] });

describe("退役远程日常入口", () => {
	const environment = {
		kind: "ssh" as const,
		connectionId: "compaction-snapshot",
		environmentId: "daily-fixture",
	};
	const cwd = environmentEntityKey(environment, "/agent/daily");
	afterEach(() => setDailyDirForTest(null, environment));
	it("分类晚到后拒绝转正，保留草稿且不创建远程会话", async () => {
		useSessionsStore.getState().activateNewSessionDraftForCwd(cwd, environment);
		const draft = useSessionsStore.getState().newSessionDraft;
		setDailyDirForTest(cwd, environment);
		piMock.createSession.mockClear();
		expect(await useSessionsStore.getState().createSession()).toBeNull();
		expect(piMock.createSession).not.toHaveBeenCalled();
		expect(useSessionsStore.getState().newSessionDraft).toEqual(draft);
	});
	it("字面远程路径不能误当本机，显式改投被拒绝", () => {
		setDailyDirForTest(cwd, environment);
		const before = useSessionsStore.getState().newSessionDraft;
		useSessionsStore.getState().setDraftCwd("/agent/daily/sub", environment);
		expect(useSessionsStore.getState().newSessionDraft).toEqual(before);
	});
	it("已装载的退役会话不能重复打开或分叉", async () => {
		setDailyDirForTest(cwd, environment);
		const m = {
			...realMeta(environmentEntityKey(environment, "old"), cwd),
			sessionFile: environmentEntityKey(environment, "/old.jsonl"),
		};
		useSessionsStore.setState({ sessions: [m], activeSessionId: m.sessionId });
		piMock.openSession.mockClear();
		piMock.forkSession.mockClear();
		expect(await useSessionsStore.getState().openFromHistory(m.sessionFile)).toEqual({ ok: false });
		expect(await useSessionsStore.getState().forkSession({ text: "x" })).toBeUndefined();
		expect(piMock.openSession).not.toHaveBeenCalled();
		expect(piMock.forkSession).not.toHaveBeenCalled();
	});
});

describe("频道主内容与普通导航", () => {
	const target = {
		environment: { kind: "local" as const },
		databaseId: "fixture-db",
		projectRoot: "/fixture",
		topic: "work",
	};
	afterEach(() => useChannelNavigation.getState().showConversation());

	it("显式切换真实会话返回普通内容但保留频道侧栏", () => {
		const meta = realMeta("channel-return", "/fixture");
		useSessionsStore.setState({ sessions: [meta], activeSessionId: meta.sessionId });
		useTranscriptStore.getState().resetSession(meta.sessionId);
		useChannelNavigation.getState().setSidebarMode("channels");
		useChannelNavigation.getState().openChannel(target);
		useSessionsStore.getState().switchSession(meta.sessionId);
		expect(useChannelNavigation.getState()).toMatchObject({
			content: "conversation",
			sidebarMode: "channels",
		});
	});

	it("已有后台新会话草稿时显式新建也能离开频道", () => {
		useSessionsStore.setState({ sessions: [], activeSessionId: null });
		useSessionsStore.getState().activateNewSessionDraft();
		useChannelNavigation.getState().openChannel(target);
		useSessionsStore.getState().activateNewSessionDraft();
		expect(useChannelNavigation.getState().content).toBe("conversation");
	});

	it("迟到的会话打开不能覆盖后来选中的频道", async () => {
		const meta = realMeta("channel-late", "/fixture");
		let release!: (value: SessionMeta) => void;
		piMock.openSession.mockImplementationOnce(
			() =>
				new Promise<SessionMeta>((resolve) => {
					release = resolve;
				}),
		);
		const opening = useSessionsStore.getState().openFromHistory(meta.sessionFile as string);
		useChannelNavigation.getState().openChannel(target);
		release(meta);
		await opening;
		expect(useChannelNavigation.getState()).toMatchObject({ content: "channel", target });
	});
});

describe("后台会话事件", () => {
	it("未知后台会话的运行事件不改变焦点、工作区或胶囊", () => {
		const foreground = realMeta("wake-foreground", "/fixture");
		const members = [{ file: foreground.sessionFile as string, sessionId: foreground.sessionId }];
		useSessionsStore.setState({ sessions: [foreground], activeSessionId: foreground.sessionId });
		useSessionWorkspaceStore.setState({ members, activeFile: foreground.sessionFile });
		const events = [
			{ type: "agent_start" },
			{
				type: "message_start",
				message: {
					role: "custom",
					customType: "channel-wakeup",
					details: { topics: ["work"] },
					timestamp: 1,
				},
			},
			{ type: "agent_end", messages: [] },
		] as SessionEvent[];
		for (const [index, event] of events.entries())
			acceptSessionEvent("wake-background", index + 1, event, () =>
				useTranscriptStore.getState().applyEvent("wake-background", event),
			);
		expect(useSessionsStore.getState().activeSessionId).toBe(foreground.sessionId);
		expect(useSessionWorkspaceStore.getState().members).toEqual(members);
		expect(
			resolveWorkspaceSessions(
				useSessionWorkspaceStore.getState().members,
				useSessionsStore.getState().sessions,
				[],
			),
		).toEqual([foreground]);
		expect(useTranscriptStore.getState().bySession["wake-background"]?.messages).toEqual([
			expect.objectContaining({ kind: "system", channelWake: { topics: ["work"] } }),
		]);
	});
});

describe("子代理详细事件跟随当前页面", () => {
	const parent = realMeta("observation-parent", "/fixture");
	const child = { ...realMeta("observation-child", "/fixture"), readOnly: true };
	const other = { ...realMeta("observation-other", "/fixture"), readOnly: true };
	const baseline = (meta: SessionMeta = child, sequence = 1): SessionBaseline => ({
		hydrationToken: `open:${meta.sessionId}`,
		meta,
		sequence,
		permissionMode: "default",
		transcript: { ...emptyTranscript(), agentActive: sequence === 1, phase: "idle" },
	});

	it("进入、返回父会话、再次进入、切换其他子代理和新会话页都会同步观察目标", async () => {
		useSessionsStore.setState({ sessions: [parent, child, other], activeSessionId: parent.sessionId });
		piMock.getSessionBaseline
			.mockResolvedValueOnce(baseline())
			.mockResolvedValueOnce(baseline(parent))
			.mockResolvedValueOnce(baseline(child, 9));
		useSessionsStore.getState().switchSession(child.sessionId);
		await vi.waitFor(() => expect(isHistoryReady(child.sessionId)).toBe(true));
		expect(piMock.setViewedSubagent).toHaveBeenLastCalledWith({ sessionId: child.sessionId });
		expect(useTranscriptStore.getState().bySession[child.sessionId]?.agentActive).toBe(true);

		useSessionsStore.getState().switchSession(parent.sessionId);
		expect(piMock.setViewedSubagent).toHaveBeenLastCalledWith({});
		expect(isHistoryReady(child.sessionId)).toBe(false);
		useSessionsStore.getState().switchSession(child.sessionId);
		await vi.waitFor(() => expect(isHistoryReady(child.sessionId)).toBe(true));
		expect(piMock.getSessionBaseline).toHaveBeenCalledTimes(3);
		expect(useTranscriptStore.getState().bySession[child.sessionId]?.agentActive).toBe(false);

		piMock.getSessionBaseline.mockResolvedValueOnce(baseline(other));
		useSessionsStore.getState().switchSession(other.sessionId);
		await vi.waitFor(() => expect(isHistoryReady(other.sessionId)).toBe(true));
		expect(piMock.setViewedSubagent).toHaveBeenLastCalledWith({ sessionId: other.sessionId });
		useSessionsStore.getState().activateNewSessionDraftForCwd("/fixture");
		expect(piMock.setViewedSubagent).toHaveBeenLastCalledWith({});
	});

	it("切到频道释放只读子代理观察，返回同一会话重新观察而不创建会话", async () => {
		useSessionsStore.setState({ sessions: [parent, child], activeSessionId: parent.sessionId });
		piMock.getSessionBaseline.mockResolvedValue(baseline());
		useSessionsStore.getState().switchSession(child.sessionId);
		await vi.waitFor(() => expect(isHistoryReady(child.sessionId)).toBe(true));
		piMock.setViewedSubagent.mockClear();
		piMock.createSession.mockClear();
		useChannelNavigation.getState().openChannel({
			environment: { kind: "local" },
			databaseId: "db",
			projectRoot: "/fixture",
			topic: "work",
		});
		expect(piMock.setViewedSubagent).toHaveBeenCalledExactlyOnceWith({});
		expect(isHistoryReady(child.sessionId)).toBe(false);
		useSessionsStore.getState().switchSession(child.sessionId);
		await vi.waitFor(() => expect(isHistoryReady(child.sessionId)).toBe(true));
		expect(piMock.setViewedSubagent).toHaveBeenCalledTimes(2);
		expect(piMock.setViewedSubagent).toHaveBeenLastCalledWith({ sessionId: child.sessionId });
		expect(piMock.createSession).not.toHaveBeenCalled();
		useSessionsStore.getState().switchSession(parent.sessionId);
	});

	it("快速离开再进入时，新基线不等待旧请求，迟到结果不能覆盖新内容", async () => {
		const old = deferred<SessionBaseline>();
		useSessionsStore.setState({ sessions: [parent, child], activeSessionId: parent.sessionId });
		piMock.getSessionBaseline.mockReturnValueOnce(old.promise).mockResolvedValueOnce(baseline(child, 9));
		useSessionsStore.getState().switchSession(child.sessionId);
		await vi.waitFor(() => expect(piMock.getSessionBaseline).toHaveBeenCalledTimes(1));
		useSessionsStore.getState().switchSession(parent.sessionId);
		useSessionsStore.getState().switchSession(child.sessionId);
		await vi.waitFor(() => expect(isHistoryReady(child.sessionId)).toBe(true));
		old.resolve(baseline());
		await old.promise;
		expect(useTranscriptStore.getState().bySession[child.sessionId]?.agentActive).toBe(false);
		expect(piMock.setViewedSubagent).toHaveBeenLastCalledWith({ sessionId: child.sessionId });
		useSessionsStore.getState().switchSession(parent.sessionId);
	});
});

function realMeta(sessionId: string, cwd: string): SessionMeta {
	return {
		sessionId,
		cwd,
		sessionFile: `/tmp/${sessionId}.jsonl`,
		active: true,
		messageCount: 0,
		createdAt: 1,
	};
}

function resetStore() {
	for (const id of Object.keys(useTranscriptStore.getState().bySession)) clearSessionHistory(id);
	for (const s of useSessionsStore.getState().sessions) clearSessionHistory(s.sessionId);
	useSessionsStore.setState({ newSessionDraft: null });
	useSessionsStore.setState({
		sessions: [],
		activeSessionId: null,
		cwd: null,
		modelsByEnvironment: {},
		modelPreferencesByEnvironment: {},
		lastUsedModel: null,
		lastUsedThinkingLevel: "medium",
		trustVersion: 0,
		permissionModes: {},
	});
	useDraftStore.setState({ bySession: {} });
	// 工作区是独立 store（顶栏展示集的事实源）：逐用例复位，避免成员从上一条用例漏过来
	useSessionWorkspaceStore.setState({ members: [], activeFile: null, epoch: 0 });
}

beforeEach(() => {
	vi.clearAllMocks();
	// openSession 的 mockImplementation 是持久实现（clearAllMocks 不清），用例之间必须显式复位
	piMock.openSession.mockReset();
	piMock.recallMessage.mockReset();
	piMock.getSessionMessages.mockReset().mockResolvedValue([]);
	piMock.getSessionBaseline
		.mockReset()
		.mockImplementation(async ({ sessionId }: { sessionId: string }): Promise<SessionBaseline> => {
			const [history, queue, todos, mode, loaded] = await Promise.all([
				piMock.getSessionMessages({ sessionId }),
				piMock.getFollowUpMessages({ sessionId }),
				piMock.getTodos({ sessionId }),
				piMock.getPermissionMode({ sessionId }),
				piMock.getLoadedSessions(),
			]);
			return {
				hydrationToken: `open:${sessionId}`,
				meta:
					useSessionsStore.getState().sessions.find((item) => item.sessionId === sessionId) ??
					realMeta(sessionId, "/fixture"),
				sequence: 0,
				permissionMode: mode,
				transcript: {
					...emptyTranscript(),
					messages: messagesToUIMessages(history),
					pendingMessages: queue,
					todos,
					compactionPause:
						loaded?.find((item: { meta: SessionMeta }) => item.meta.sessionId === sessionId)
							?.compactionPause ?? null,
				},
			};
		});
	piMock.getLoadedSessions.mockReset().mockResolvedValue([]);
	resetStore();
	useTranscriptStore.setState({ bySession: {} });
});

describe("环境失效接入图片生命周期", () => {
	it("重连入口通知对应图片预览，不误清本机或另一执行环境", () => {
		const environment = { kind: "ssh" as const, connectionId: "ssh", environmentId: "one" };
		const remote = vi.fn(),
			local = vi.fn(),
			other = vi.fn();
		const image = (ownerSessionId: string) => ({
			kind: "reference" as const,
			ownerSessionId,
			id: "entry:image:show:0",
			revision: "version",
			mimeType: "image/png",
		});
		const cleanups = [
			subscribeImageInvalidation(image(environmentEntityKey(environment, "session")), remote),
			subscribeImageInvalidation(image("local"), local),
			subscribeImageInvalidation(
				image(environmentEntityKey({ ...environment, environmentId: "another" }, "session")),
				other,
			),
		];
		try {
			invalidateEnvironmentSessions(environment);
			expect(remote).toHaveBeenCalledTimes(1);
			expect(local).not.toHaveBeenCalled();
			expect(other).not.toHaveBeenCalled();
		} finally {
			for (const cleanup of cleanups) cleanup();
		}
	});
});

describe("引用历史撤回恢复真实多附件", () => {
	it("已安装基线后撤回必须另取新分支", async () => {
		const meta = realMeta("recall-pending-bundle", "/fixture");
		piMock.getSessionMessages
			.mockResolvedValueOnce([
				{
					role: "user",
					text: "old branch",
					images: [],
					thinking: "",
					tools: [],
					timestamp: 1,
					entryId: "old",
				},
			] as never)
			.mockResolvedValueOnce([
				{
					role: "user",
					text: "new branch",
					images: [],
					thinking: "",
					tools: [],
					timestamp: 1,
					entryId: "new",
				},
			] as never);
		useSessionsStore.setState({
			sessions: [meta],
			activeSessionId: meta.sessionId,
			permissionModes: { [meta.sessionId]: "fullAccess" },
		});
		piMock.openSession.mockResolvedValue(meta);
		if (!meta.sessionFile) throw new Error("Missing fixture session file");
		const opening = useSessionsStore.getState().openFromHistory(meta.sessionFile);
		vi.stubGlobal("window", { dispatchEvent: vi.fn() });
		try {
			await opening;
			piMock.recallMessage.mockResolvedValueOnce({ text: "recalled", images: [] });
			const recalling = useSessionsStore.getState().recallMessage({ entryId: "old" });
			await vi.waitFor(() => expect(piMock.getSessionBaseline).toHaveBeenCalledTimes(2));
			await recalling;
			await Promise.resolve();
			expect(useTranscriptStore.getState().bySession[meta.sessionId]?.messages).toEqual(
				messagesToUIMessages([
					{
						role: "user",
						text: "new branch",
						images: [],
						thinking: "",
						tools: [],
						timestamp: 1,
						entryId: "new",
					},
				]),
			);
		} finally {
			await opening;
			vi.unstubAllGlobals();
		}
	});
	it.each([false, true])("撤回返回时切到另一会话=%s，原图仍只进入原目标草稿", async (changed) => {
		const a = realMeta("recall-a", "/fixture/a"),
			b = realMeta("recall-b", "/fixture/b");
		const images = [
			{ data: "AQID", mimeType: "image/png" },
			{ data: "BAUG", mimeType: "image/png" },
		];
		useSessionsStore.setState({ sessions: [a, b], activeSessionId: a.sessionId });
		const response = deferred<{ text: string; images: typeof images }>();
		piMock.recallMessage.mockReturnValueOnce(response.promise);
		vi.stubGlobal("window", { dispatchEvent: vi.fn() });
		try {
			const recalling = useSessionsStore.getState().recallMessage({ entryId: "actual-user-entry" });
			if (changed) useSessionsStore.setState({ activeSessionId: b.sessionId });
			response.resolve({ text: "recalled", images });
			await recalling;
			expect(piMock.recallMessage).toHaveBeenCalledExactlyOnceWith({
				sessionId: a.sessionId,
				ref: { entryId: "actual-user-entry" },
			});
			expect(useDraftStore.getState().bySession[a.sessionId]?.images).toEqual(images);
			expect(useDraftStore.getState().bySession[b.sessionId]).toBeUndefined();
			expect(useSessionsStore.getState().activeSessionId).toBe(changed ? b.sessionId : a.sessionId);
			expect(piMock.getSessionBaseline).toHaveBeenCalledWith({
				sessionId: a.sessionId,
				imageMode: "references",
				historyTurns: 4,
			});
		} finally {
			vi.unstubAllGlobals();
		}
	});
});

describe("V04 current directory projection (ticket 10 target)", () => {
	const projectedCwd = () => selectActiveCwd(useSessionsStore.getState());
	it("unknown ID activation preserves cwd fallback; a known activation repairs inconsistent seeds", () => {
		useSessionsStore.setState({
			sessions: [realMeta("known", "/known")],
			activeSessionId: "known",
			cwd: "/old",
		});
		useSessionsStore.getState().switchSession("missing");
		expect(useSessionsStore.getState().activeSessionId).toBe("missing");
		expect(useSessionsStore.getState().cwd).toBe("/old");
		expect(projectedCwd()).toBe("/old");
		useSessionsStore.getState().switchSession("known");
		expect(useSessionsStore.getState().cwd).toBe(projectedCwd());
	});
	it("external seeds stay native, and host commit notifies once with the final active mirror", () => {
		useSessionsStore.setState({
			sessions: [realMeta("old", "/old"), realMeta("new", "/new")],
			activeSessionId: "old",
			cwd: "/seed",
		});
		expect(useSessionsStore.getState().cwd).toBe("/seed");
		expect(projectedCwd()).toBe("/old");
		const commits: Array<{ active: string | null; cwd: string | null }> = [];
		const off = useSessionsStore.subscribe((state) => {
			expect(state.cwd).toBe(selectActiveCwd(state));
			commits.push({ active: state.activeSessionId, cwd: state.cwd });
		});
		try {
			useSessionsStore.getState().switchSession("new");
			expect(commits).toEqual([{ active: "new", cwd: "/new" }]);
		} finally {
			off();
		}
	});
	it("draft null cwd is authoritative when the last real session closes", async () => {
		useSessionsStore.getState().activateNewSessionDraft();
		useSessionsStore.setState({
			sessions: [realMeta("last", "/last")],
			activeSessionId: "last",
			cwd: "/last",
		});
		await useSessionsStore.getState().closeSession("last");
		expect(projectedCwd()).toBeNull();
		expect(useSessionsStore.getState().cwd).toBeNull();
	});
	it("directory cancellation is inert; choosing a directory mirrors draft cwd", async () => {
		useSessionsStore.getState().activateNewSessionDraft();
		const before = useSessionsStore.getState().cwd;
		piMock.pickDirectory.mockResolvedValueOnce(null);
		await useSessionsStore.getState().pickDirectory();
		expect(useSessionsStore.getState().cwd).toBe(before);
		piMock.pickDirectory.mockResolvedValueOnce("/chosen");
		await useSessionsStore.getState().pickDirectory();
		expect(useSessionsStore.getState().cwd).toBe("/chosen");
		expect(useSessionsStore.getState().cwd).toBe(projectedCwd());
	});
	it("fork repairs a manually seeded stale mirror from the final active meta", async () => {
		useSessionsStore.setState({
			sessions: [realMeta("parent", "/parent")],
			activeSessionId: "parent",
			cwd: "/stale",
		});
		piMock.forkSession.mockResolvedValueOnce(realMeta("fork-cwd", "/parent"));
		await useSessionsStore.getState().forkSession({});
		expect(useSessionsStore.getState().activeSessionId).toBe("fork-cwd");
		expect(projectedCwd()).toBe("/parent");
		expect(useSessionsStore.getState().cwd).toBe(projectedCwd());
	});
});

describe("partitionSessionsByPin", () => {
	const list = ["a", "b", "c", "d"].map((id) => realMeta(id, "/p"));
	const ids = (sessions: SessionMeta[]) => sessions.map((s) => s.sessionId);

	it("无置顶时原样返回（同一引用）", () => {
		expect(partitionSessionsByPin(list, [])).toBe(list);
	});

	it("置顶区在左，内部保持既有顺序（可拖动互换）", () => {
		expect(ids(partitionSessionsByPin(list, ["c", "a"]))).toEqual(["a", "c", "b", "d"]);
	});

	it("未知 id（会话已被外部删除）忽略，不生成空槽", () => {
		expect(ids(partitionSessionsByPin(list, ["ghost", "b"]))).toEqual(["b", "a", "c", "d"]);
		expect(partitionSessionsByPin(list, ["ghost"])).toBe(list);
	});
});

describe("closeSession", () => {
	it("关闭真实会话：正常走后端并落盘", async () => {
		useSessionsStore.setState({ sessions: [realMeta("r1", "/proj/a")], activeSessionId: "r1" });
		await useSessionsStore.getState().closeSession("r1");
		expect(piMock.closeSession).toHaveBeenCalledWith({ sessionId: "r1" });
	});

	it("关闭跨项目激活会话：cwd 同步切到剩余会话的项目（B5）", async () => {
		useSessionsStore.setState({
			sessions: [realMeta("r1", "/proj/a"), realMeta("r2", "/proj/b")],
			activeSessionId: "r2",
			cwd: "/proj/b",
		});
		await useSessionsStore.getState().closeSession("r2");
		const state = useSessionsStore.getState();
		expect(state.activeSessionId).toBe("r1");
		expect(state.cwd).toBe("/proj/a");
	});

	it("后端拒绝（agent 在跑/等审批）→ 渲染层状态原样保留（事务语义，不留半个动作）", async () => {
		useSessionsStore.setState({
			sessions: [realMeta("r1", "/proj/a")],
			activeSessionId: "r1",
			cwd: "/proj/a",
		});
		useTranscriptStore.getState().loadHistory("r1", []); // 造一个已装载的 transcript 条目
		piMock.closeSession.mockResolvedValueOnce({ closed: false });

		const result = await useSessionsStore.getState().closeSession("r1");

		expect(result).toEqual({ closed: false });
		const state = useSessionsStore.getState();
		expect(state.sessions.map((s) => s.sessionId)).toEqual(["r1"]); // 条目还在
		expect(state.activeSessionId).toBe("r1");
		// transcript 也没被清（不能出现「后端还活着、前端已消失」）
		expect(useTranscriptStore.getState().bySession.r1).toBeDefined();
	});

	it("后端异常（抛错）→ 同样保留状态并提示，不静默", async () => {
		useSessionsStore.setState({ sessions: [realMeta("r1", "/proj/a")], activeSessionId: "r1" });
		piMock.closeSession.mockRejectedValueOnce(new Error("boom"));
		const result = await useSessionsStore.getState().closeSession("r1");
		expect(result).toEqual({ closed: false });
		expect(useSessionsStore.getState().sessions.map((s) => s.sessionId)).toEqual(["r1"]);
	});

	it("关闭后台会话：active 与 cwd 不变", async () => {
		useSessionsStore.setState({
			sessions: [realMeta("r1", "/proj/a"), realMeta("r2", "/proj/b")],
			activeSessionId: "r1",
			cwd: "/proj/a",
		});
		await useSessionsStore.getState().closeSession("r2");
		const state = useSessionsStore.getState();
		expect(state.activeSessionId).toBe("r1");
		expect(state.cwd).toBe("/proj/a");
	});
});

describe("switchSession", () => {
	it("reconciles a remote pause from the live instance and discards it when that instance disappears", async () => {
		const environment = {
			kind: "ssh",
			connectionId: "compaction-snapshot",
			environmentId: "isolated",
		} as const;
		const id = environmentEntityKey(environment, "paused");
		const meta: SessionMeta = {
			sessionId: id,
			cwd: environmentEntityKey(environment, "/fixture"),
			active: true,
			messageCount: 1,
			createdAt: 1,
		};
		useSessionsStore.setState({ sessions: [meta], activeSessionId: null });
		useTranscriptStore.getState().loadHistory(id, []);
		piMock.getLoadedSessions.mockResolvedValue([
			{
				meta: { ...meta, sessionId: "paused", cwd: "/fixture" },
				sequence: 3,
				pendingMessages: [pending("pending")],
				streaming: false,
				compacting: false,
				permissionMode: "default",
				compactionPause: { reason: "still-over-threshold", tokens: 170000, thresholdTokens: 160000 },
			},
		]);
		await synchronizeEnvironmentSessions(environment, invalidateEnvironmentSessions(environment));
		expect(useTranscriptStore.getState().bySession[id]).toMatchObject({
			compactionPause: { reason: "still-over-threshold" },
			pendingMessages: [pending("pending")],
			agentActive: false,
		});
		piMock.getLoadedSessions.mockResolvedValue([]);
		await synchronizeEnvironmentSessions(environment, invalidateEnvironmentSessions(environment));
		expect(useTranscriptStore.getState().bySession[id]).toMatchObject({
			compactionPause: null,
			summarizationRetry: null,
			pendingMessages: [],
		});
	});
	it("离线或恢复中的远端会话只展示缓存，不请求尚未接续的服务", async () => {
		const environment = { kind: "ssh", connectionId: "offline", environmentId: "data" } as const;
		const id = environmentEntityKey(environment, "cached");
		const cwd = environmentEntityKey(environment, "/project");
		const cached = { ...emptyTranscript(), pendingPermissions: [], pendingDialogs: [] };
		useToastsStore.setState({ toasts: [] });
		useSessionsStore.setState({ sessions: [realMeta(id, cwd)], activeSessionId: null });
		useTranscriptStore.setState({ bySession: { [id]: cached } });
		pauseEnvironmentEvents(environment);
		try {
			useSessionsStore.getState().switchSession(id);
			await new Promise<void>((resolve) => setImmediate(resolve));
			expect(useSessionsStore.getState().activeSessionId).toBe(id);
			expect(useTranscriptStore.getState().bySession[id]).toBe(cached);
			expect(useToastsStore.getState().toasts).toHaveLength(0);
		} finally {
			resumeEnvironmentEvents(environment);
		}
	});

	it("切到真实会话：cwd 跟随该会话的项目", () => {
		useSessionsStore.setState({
			sessions: [realMeta("r1", "/proj/a")],
			activeSessionId: "r1",
			cwd: "/proj/a",
		});
		useSessionsStore.getState().switchSession("r1");
		expect(useSessionsStore.getState().cwd).toBe("/proj/a");
	});
});

describe("openFromHistory", () => {
	it("lands history without stealing focus when an external notification target guard expires", async () => {
		piMock.openSession.mockResolvedValue(realMeta("expired-target", "/project"));
		const previous = useSessionsStore.getState().activeSessionId;
		const result = await useSessionsStore.getState().openFromHistory("/project/expired.jsonl", () => false);
		expect(result).toMatchObject({ ok: true, latest: false });
		expect(useSessionsStore.getState().activeSessionId).toBe(previous);
	});
	it("运行中子会话已收到实时事件时保留流式进度，不回放静态历史覆盖", async () => {
		piMock.openSession.mockResolvedValue(realMeta("sub-1", "/proj"));
		useTranscriptStore.getState().applyEvent("sub-1", { type: "agent_start" } as SessionEvent);

		piMock.getSessionBaseline.mockResolvedValueOnce({
			hydrationToken: "open:sub-1",
			meta: realMeta("sub-1", "/proj"),
			sequence: 1,
			permissionMode: "default",
			transcript: useTranscriptStore.getState().bySession["sub-1"],
		});
		await useSessionsStore.getState().openFromHistory("/tmp/sub-1.jsonl");

		expect(piMock.getSessionMessages).not.toHaveBeenCalled();
		expect(piMock.getSessionBaseline).toHaveBeenCalledWith({
			sessionId: "sub-1",
			imageMode: "references",
			historyTurns: 4,
		});
		// 活动轮次、队列和todo来自同一基线，不再分别读取静态快照。
		expect(piMock.getFollowUpMessages).not.toHaveBeenCalled();
		expect(piMock.getTodos).not.toHaveBeenCalled();
		expect(useTranscriptStore.getState().bySession["sub-1"]?.agentActive).toBe(true);
		expect(useSessionsStore.getState().activeSessionId).toBe("sub-1");
	});

	it("打开会话时以后端默认权限为准", async () => {
		piMock.openSession.mockResolvedValue(realMeta("hist-2", "/proj"));
		piMock.getSessionMessages.mockResolvedValue([]);
		piMock.getPermissionMode.mockResolvedValue("default");

		await useSessionsStore.getState().openFromHistory("/tmp/hist-2.jsonl");

		expect(piMock.setPermissionMode).not.toHaveBeenCalled();
		expect(useSessionsStore.getState().permissionModes["hist-2"]).toBeUndefined();
	});

	it("没有记录时保持后端默认值（新会话/fork 不受影响）", async () => {
		piMock.openSession.mockResolvedValue(realMeta("hist-3", "/proj"));
		piMock.getSessionMessages.mockResolvedValue([]);
		piMock.getPermissionMode.mockResolvedValue("default");

		await useSessionsStore.getState().openFromHistory("/tmp/hist-3.jsonl");

		expect(piMock.setPermissionMode).not.toHaveBeenCalled();
	});

	it("非 live 会话：历史/队列/todo 各恰好装载一次", async () => {
		piMock.openSession.mockResolvedValue(realMeta("hist-1", "/proj"));
		piMock.getSessionMessages.mockResolvedValue([]);

		await useSessionsStore.getState().openFromHistory("/tmp/hist-1.jsonl");

		expect(piMock.getSessionMessages).toHaveBeenCalledTimes(1);
		expect(piMock.getFollowUpMessages).toHaveBeenCalledTimes(1);
		expect(piMock.getTodos).toHaveBeenCalledTimes(1);
		expect(useTranscriptStore.getState().bySession["hist-1"]).toBeDefined();
	});
});

describe("历史就绪屏障", () => {
	const history = (text: string, timestamp: number) =>
		[
			{
				role: "user",
				text,
				thinking: "",
				tools: [],
				images: [],
				timestamp,
			},
		] as never[];

	it("打开前已有实时run：原子安装完整分支及活动轮次，并用本次令牌ACK", async () => {
		piMock.openSession.mockImplementationOnce(async () => {
			useTranscriptStore.getState().applyEvent("wake", { type: "agent_start" } as SessionEvent);
			return realMeta("wake", "/proj");
		});
		piMock.getSessionBaseline.mockImplementationOnce(async () => ({
			hydrationToken: "open:wake",
			meta: realMeta("wake", "/proj"),
			sequence: 1,
			permissionMode: "default",
			transcript: {
				...useTranscriptStore.getState().bySession.wake,
				messages: messagesToUIMessages(history("旧消息", 1).concat(history("频道提醒", 2))),
			},
		}));
		await useSessionsStore.getState().openFromHistory("/proj/wake.jsonl");
		expect(useTranscriptStore.getState().bySession.wake?.agentActive).toBe(true);
		await vi.waitFor(() => expect(isHistoryReady("wake")).toBe(true));
		expect(
			useTranscriptStore
				.getState()
				.bySession.wake?.messages.filter((m) => m.kind === "user")
				.map((m) => m.text),
		).toEqual(["旧消息", "频道提醒"]);
		expect(piMock.markSessionHistoryReady).toHaveBeenCalledTimes(1);
	});

	it("历史IPC期间新轮次抢跑：安装边界后的增量保留streaming，无需整段重拉", async () => {
		const snapshot = deferred<never[]>();
		piMock.openSession.mockResolvedValue(realMeta("race", "/proj"));
		piMock.getSessionMessages.mockImplementationOnce(() => snapshot.promise);
		const opening = useSessionsStore.getState().openFromHistory("/proj/race.jsonl");
		await vi.waitFor(() => expect(piMock.getSessionMessages).toHaveBeenCalledTimes(1));
		const start = { type: "agent_start" } as SessionEvent;
		const delta = {
			type: "message_update",
			assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "进行中" },
		} as SessionEvent;
		acceptSessionEvent("race", 1, start, () => useTranscriptStore.getState().applyEvent("race", start));
		acceptSessionEvent("race", 2, delta, () => useTranscriptStore.getState().applyEvent("race", delta));
		snapshot.resolve(history("完整历史", 1));
		await opening;
		expect(useTranscriptStore.getState().bySession.race?.agentActive).toBe(true);
		expect(useTranscriptStore.getState().bySession.race?.streaming?.text).toBe("进行中");
		expect(isHistoryReady("race")).toBe(true);
		const settled = { type: "agent_settled", aborted: false } as SessionEvent;
		acceptSessionEvent("race", 3, settled, () => useTranscriptStore.getState().applyEvent("race", settled));
		expect(piMock.getSessionMessages).toHaveBeenCalledTimes(1);
		await vi.waitFor(() => expect(isHistoryReady("race")).toBe(true));
		expect(
			useTranscriptStore
				.getState()
				.bySession.race?.messages.filter((m) => m.kind === "user")
				.map((m) => m.text),
		).toEqual(["完整历史"]);
	});

	it("IPC 期间一整轮已结束：即使返回时 idle，也不能用开工前的旧快照", async () => {
		const snapshot = deferred<never[]>();
		piMock.openSession.mockResolvedValue(realMeta("fast", "/proj"));
		piMock.getSessionMessages.mockImplementationOnce(() => snapshot.promise);
		const opening = useSessionsStore.getState().openFromHistory("/proj/fast.jsonl");
		await vi.waitFor(() => expect(piMock.getSessionMessages).toHaveBeenCalledTimes(1));
		const events = [
			{ type: "agent_start" },
			{
				type: "message_start",
				message: { role: "user", timestamp: 2, content: [{ type: "text", text: "新一轮已写入" }] },
			},
			{ type: "agent_settled", aborted: false },
		] as SessionEvent[];
		for (const [index, event] of events.entries())
			acceptSessionEvent("fast", index + 1, event, () =>
				useTranscriptStore.getState().applyEvent("fast", event),
			);
		snapshot.resolve(history("开工前快照", 1));
		await opening;
		await vi.waitFor(() => expect(isHistoryReady("fast")).toBe(true));
		expect(
			useTranscriptStore
				.getState()
				.bySession.fast?.messages.filter((m) => m.kind === "user")
				.map((m) => m.text),
		).toEqual(["开工前快照", "新一轮已写入"]);
	});

	it("关闭后同 ID 重开：旧实例迟到快照不能覆盖新实例或提前 ACK", async () => {
		const old = deferred<never[]>();
		piMock.openSession.mockResolvedValue({
			...realMeta("same", "/proj"),
			sessionFile: "/proj/same.jsonl",
		});
		piMock.getSessionMessages.mockImplementationOnce(() => old.promise);
		const first = useSessionsStore.getState().openFromHistory("/proj/same.jsonl");
		await vi.waitFor(() => expect(piMock.getSessionMessages).toHaveBeenCalledTimes(1));
		await useSessionsStore.getState().closeSession("same");
		piMock.getSessionMessages.mockResolvedValueOnce(history("新实例历史", 2));
		await useSessionsStore.getState().openFromHistory("/proj/same.jsonl");
		old.resolve(history("旧实例历史", 1));
		await first;
		expect(
			useTranscriptStore
				.getState()
				.bySession.same?.messages.filter((m) => m.kind === "user")
				.map((m) => m.text),
		).toEqual(["新实例历史"]);
		expect(piMock.markSessionHistoryReady).toHaveBeenCalledTimes(1);
	});

	it("补拉在途时关闭：迟到结果不重建已关会话", async () => {
		piMock.openSession.mockImplementationOnce(async () => {
			useTranscriptStore.getState().applyEvent("closed", { type: "agent_start" } as SessionEvent);
			return realMeta("closed", "/proj");
		});
		await useSessionsStore.getState().openFromHistory("/proj/closed.jsonl");
		const late = deferred<never[]>();
		piMock.getSessionMessages.mockImplementationOnce(() => late.promise);
		useTranscriptStore
			.getState()
			.applyEvent("closed", { type: "agent_settled", aborted: false } as SessionEvent);
		const loading = retrySessionHistory("closed");
		await useSessionsStore.getState().closeSession("closed");
		late.resolve(history("迟到", 1));
		await loading;
		expect(useTranscriptStore.getState().bySession.closed).toBeUndefined();
		expect(isHistoryReady("closed")).toBe(false);
	});
});

describe("forkSession", () => {
	it("装载三件套失败：toast 提示（异常穿透不残留 store 错误态）", async () => {
		piMock.getSessionMessages.mockRejectedValue(new Error("bundle boom"));
		useSessionsStore.setState({
			sessions: [realMeta("r1", "/proj")],
			activeSessionId: "r1",
		});
		piMock.forkSession.mockResolvedValue(realMeta("fork-1", "/proj"));

		await useSessionsStore.getState().forkSession({});

		expect(
			useToastsStore
				.getState()
				.toasts.some(
					(t) => t.severity === "warning" && t.titleKey === "toast.forkFailed" && t.detail === "bundle boom",
				),
		).toBe(true);
	});
});

describe("乐观会话设置（optimisticSessionSetting 骨架）", () => {
	it("切模型成功：跟随值 + 会话条目乐观更新，ui-state 持久化", async () => {
		useSessionsStore.setState({
			modelsByEnvironment: {
				[environmentKey(LOCAL_ENVIRONMENT)]: [
					{ provider: "deepseek", providerName: "DeepSeek", id: "v4", label: "V4", authed: true },
				],
			},
			sessions: [{ ...realMeta("s1", "/p"), modelFallbackMessage: "saved model unavailable" }],
			activeSessionId: "s1",
		});
		await useSessionsStore.getState().setCurrentModel("deepseek", "v4");
		expect(useSessionsStore.getState().sessions[0]?.modelFallbackMessage).toBeUndefined();
		expect(piMock.setModel).toHaveBeenCalledWith({ sessionId: "s1", provider: "deepseek", modelId: "v4" });
		expect(useSessionsStore.getState().lastUsedModel).toEqual({ provider: "deepseek", modelId: "v4" });
		expect(useSessionsStore.getState().sessions[0]?.model).toEqual({ provider: "deepseek", modelId: "v4" });
		expect(piMock.saveUiState).toHaveBeenCalledWith({
			state: { lastUsedModel: { provider: "deepseek", modelId: "v4" }, lastUsedThinkingLevel: "medium" },
		});
	});

	it("切模型后以执行端的实际档位更新会话和跟随值", async () => {
		useSessionsStore.setState({
			sessions: [{ ...realMeta("s1", "/p"), thinkingLevel: "medium" }],
			activeSessionId: "s1",
		});
		piMock.setModel.mockResolvedValueOnce({ thinkingLevel: "off" });
		await useSessionsStore.getState().setCurrentModel("deepseek", "v4");
		expect(useSessionsStore.getState().sessions[0]?.thinkingLevel).toBe("off");
		expect(useSessionsStore.getState().lastUsedThinkingLevel).toBe("off");
		expect(piMock.saveUiState).toHaveBeenLastCalledWith({ state: { lastUsedThinkingLevel: "off" } });
	});

	it("先前的原声确认迟到，不重发旧切换也不弹失败提示", async () => {
		useSessionsStore.setState({ sessions: [realMeta("s1", "/p")], activeSessionId: "s1" });
		const pending = deferred<never>();
		piMock.setModel.mockReturnValueOnce(pending.promise);
		const old = useSessionsStore.getState().setCurrentModel("openai", "gpt-6.3-astra");
		await useSessionsStore.getState().setCurrentModel("openai-codex", "gpt-6.3-astra");
		pending.reject(Error("audio_confirmation_required"));
		await old;
		expect(piMock.setModel).toHaveBeenCalledTimes(2);
		expect(useSessionsStore.getState().sessions[0]?.model?.provider).toBe("openai-codex");
		expect(toastKeys()).not.toContain("toast.modelSwitchFailed");
	});

	it("切模型答复迟到时不覆盖随后选择的思考档位", async () => {
		useSessionsStore.setState({
			sessions: [{ ...realMeta("s1", "/p"), thinkingLevel: "medium" }],
			activeSessionId: "s1",
		});
		const pending = deferred<{ thinkingLevel: string }>();
		piMock.setModel.mockReturnValueOnce(pending.promise);
		const switching = useSessionsStore.getState().setCurrentModel("deepseek", "v4");
		await useSessionsStore.getState().setThinkingLevel("high");
		pending.resolve({ thinkingLevel: "off" });
		await switching;
		expect(useSessionsStore.getState().sessions[0]?.thinkingLevel).toBe("high");
		expect(useSessionsStore.getState().lastUsedThinkingLevel).toBe("high");
		expect(piMock.saveUiState).toHaveBeenLastCalledWith({ state: { lastUsedThinkingLevel: "high" } });
	});

	it("切模型失败：跟随值 + 会话条目整体回滚，ui-state 以旧值重新持久化", async () => {
		const previousModel = { provider: "deepseek", modelId: "v4" };
		useSessionsStore.setState({
			modelsByEnvironment: {
				[environmentKey(LOCAL_ENVIRONMENT)]: [
					{ provider: "anthropic", providerName: "Anthropic", id: "sonnet", label: "Sonnet", authed: true },
				],
			},
			sessions: [
				{
					...realMeta("s1", "/p"),
					model: previousModel,
					thinkingLevel: "high",
					modelFallbackMessage: "saved model unavailable",
				},
			],
			activeSessionId: "s1",
			modelPreferencesByEnvironment: {
				[environmentKey(LOCAL_ENVIRONMENT)]: { lastUsedModel: previousModel, lastUsedThinkingLevel: "high" },
			},
		});
		piMock.setModel.mockRejectedValueOnce(new Error("no key"));
		await useSessionsStore.getState().setCurrentModel("anthropic", "sonnet");
		expect(useSessionsStore.getState().lastUsedModel).toEqual(previousModel);
		expect(useSessionsStore.getState().lastUsedThinkingLevel).toBe("high");
		expect(useSessionsStore.getState().sessions[0]?.model).toEqual(previousModel);
		expect(useSessionsStore.getState().sessions[0]?.thinkingLevel).toBe("high");
		expect(useSessionsStore.getState().sessions[0]?.modelFallbackMessage).toBe("saved model unavailable");
		expect(piMock.saveUiState).toHaveBeenLastCalledWith({
			state: { lastUsedModel: previousModel, lastUsedThinkingLevel: "high" },
		});
	});

	it("切思考深度失败：回滚（setThinkingLevel 路径同骨架）", async () => {
		useSessionsStore.setState({
			sessions: [{ ...realMeta("s1", "/p"), thinkingLevel: "low" }],
			activeSessionId: "s1",
			modelPreferencesByEnvironment: {
				[environmentKey(LOCAL_ENVIRONMENT)]: { lastUsedModel: null, lastUsedThinkingLevel: "low" },
			},
		});
		piMock.setThinkingLevel.mockRejectedValueOnce(new Error("boom"));
		await useSessionsStore.getState().setThinkingLevel("high");
		expect(useSessionsStore.getState().lastUsedThinkingLevel).toBe("low");
		expect(useSessionsStore.getState().sessions[0]?.thinkingLevel).toBe("low");
	});
});

describe("permissionModes「缺 key = default」语义", () => {
	it("真实会话乐观置非 default，失败回滚到 default 时删 key", async () => {
		useSessionsStore.setState({ sessions: [realMeta("s1", "/p")], activeSessionId: "s1" });
		piMock.setPermissionMode.mockRejectedValueOnce(new Error("boom"));
		await useSessionsStore.getState().setSessionPermissionMode("s1", "fullAccess");
		expect(useSessionsStore.getState().permissionModes).toEqual({});
	});

	it("成功置 default = 显式删 key（不留 'default' 字面值）", async () => {
		useSessionsStore.setState({
			sessions: [realMeta("s1", "/p")],
			activeSessionId: "s1",
			permissionModes: { s1: "fullAccess" },
		});
		await useSessionsStore.getState().setSessionPermissionMode("s1", "default");
		expect(useSessionsStore.getState().permissionModes).toEqual({});
		expect(piMock.setPermissionMode).toHaveBeenCalledWith({ sessionId: "s1", mode: "default" });
	});

	it("成功修改权限只交给后端保存", async () => {
		useSessionsStore.setState({ sessions: [realMeta("s1", "/p")], activeSessionId: "s1" });
		await useSessionsStore.getState().setSessionPermissionMode("s1", "fullAccess");
		expect(piMock.setPermissionMode).toHaveBeenCalledWith({ sessionId: "s1", mode: "fullAccess" });
		expect(piMock.saveUiState).not.toHaveBeenCalled();
	});
});

describe("switchSession 懒加载兑底", () => {
	it("已有数据不擅自重载；无 entry 的目标会话补拉四件套", async () => {
		useSessionsStore.setState({
			sessions: [realMeta("s1", "/p"), realMeta("s2", "/p")],
			activeSessionId: "s2",
		});
		// 已有 entry、没有打开中的历史装载 → 不因切换擅自重置条目
		useTranscriptStore
			.getState()
			.applyEvent("s2", { type: "pending_messages", pendingMessages: [pending("pending")] });
		useSessionsStore.getState().switchSession("s2");
		expect(piMock.getSessionMessages).not.toHaveBeenCalled();

		// s1 无任何 entry → 切换触发补拉
		useSessionsStore.getState().switchSession("s1");
		await vi.waitFor(() => expect(piMock.getSessionMessages).toHaveBeenCalledWith({ sessionId: "s1" }));
		expect(useSessionsStore.getState().activeSessionId).toBe("s1");
	});
});

describe("记住上次项目目录（lastCwd）", () => {
	// ui-preferences 是模块级单例，用例之间要显式清干净（store.setLastCwd 同值会短路，否则后续断言看不到写盘）
	beforeEach(() => useUiPreferencesStore.setState({ lastCwd: null }));

	it("从历史打开会话后记住该项目（重启启动页预填）", async () => {
		piMock.openSession.mockResolvedValue(realMeta("h1", "/work/alpha"));
		piMock.getSessionMessages.mockResolvedValue([]);
		await useSessionsStore.getState().openFromHistory("/work/alpha/s.jsonl");
		expect(useUiPreferencesStore.getState().lastCwd).toBe("/work/alpha");
		expect(piMock.saveUiState).toHaveBeenLastCalledWith({ state: { lastCwd: "/work/alpha" } });
	});

	it("切会话后记住该会话的项目", () => {
		useSessionsStore.setState({
			sessions: [realMeta("a", "/work/alpha"), realMeta("b", "/work/beta")],
			activeSessionId: "a",
		});
		useSessionsStore.getState().switchSession("b");
		expect(piMock.saveUiState).toHaveBeenLastCalledWith({ state: { lastCwd: "/work/beta" } });
	});

	it("首条消息 promotion 成功后记住该项目", async () => {
		piMock.createSession.mockResolvedValue(realMeta("new-1", "/work/gamma"));
		useSessionsStore.getState().activateNewSessionDraft("/work/gamma");
		await useSessionsStore.getState().createSession();
		expect(useUiPreferencesStore.getState().lastCwd).toBe("/work/gamma");
		expect(piMock.saveUiState).toHaveBeenLastCalledWith({ state: { lastCwd: "/work/gamma" } });
	});

	it("在选择器里选项目（setDraftCwd）后立刻记住：首启选完项目没发消息就退出，下次也不用重选", () => {
		useSessionsStore.getState().activateNewSessionDraft("/work/alpha");
		piMock.saveUiState.mockClear();
		useSessionsStore.getState().setDraftCwd("/work/beta");
		expect(useSessionsStore.getState().newSessionDraft?.cwd).toBe("/work/beta");
		expect(useUiPreferencesStore.getState().lastCwd).toBe("/work/beta");
		expect(piMock.saveUiState).toHaveBeenLastCalledWith({ state: { lastCwd: "/work/beta" } });
	});

	it("同项目不重复写盘（避免切会话时刷 ui-state）", () => {
		useUiPreferencesStore.setState({ lastCwd: "/work/alpha" });
		useSessionsStore.setState({
			sessions: [realMeta("a", "/work/alpha"), realMeta("b", "/work/alpha")],
			activeSessionId: "a",
		});
		vi.clearAllMocks();
		useSessionsStore.getState().switchSession("b");
		expect(piMock.saveUiState).not.toHaveBeenCalled();
	});
});

// ---------------------------------------------------------------------------
// P0（spec channel-watch-retention-catchup §6.2）：自动卸载与用户关闭走不同 intent
// 阶段 0 红测：固定契约，实现见 plan 阶段 1.2。
// ---------------------------------------------------------------------------

describe("unloadSession（自动 GC）的 intent 标记", () => {
	it("自动卸载传 intent:'gc'（后端据此区分自动 GC 与用户意图，只对 GC 做订阅守卫）", async () => {
		useSessionsStore.setState({ sessions: [realMeta("r1", "/proj/a")], activeSessionId: null });

		await useSessionsStore.getState().unloadSession("r1");

		expect(piMock.closeSession).toHaveBeenCalledWith({ sessionId: "r1", intent: "gc" });
	});

	it("用户主动关闭不传 intent（保持既有语义：订阅不挡用户）", async () => {
		useSessionsStore.setState({ sessions: [realMeta("r2", "/proj/a")], activeSessionId: null });

		await useSessionsStore.getState().closeSession("r2");

		expect(piMock.closeSession).toHaveBeenCalledWith({ sessionId: "r2" });
	});
});

// ---------------------------------------------------------------------------
// 阶段 0 红测（spec sidebar-session-switch-stability D2/D3/D5、§5 导航 / GC）：
// ① 异步导航 latest-wins（旧 open/create/fork 迟到不得抢回 active）
// ② 同 sessionFile 的 open single-flight（同一文件同时只发一次 IPC、bundle 不并发重复）
// ③ GC close 在途时用户选中被卸载会话 → close 返回后 reopen 恢复，而不是把它抹掉
// 实现见 plan 阶段 2 / 3。
// ---------------------------------------------------------------------------

/** 手写 deferred：要精确控制「异步动作什么时候返回」，才能复现点击与响应的交错 */
function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (error: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

function toastKeys(): string[] {
	return useToastsStore
		.getState()
		.toasts.filter((t) => t.titleKey !== undefined)
		.map((t) => `${t.titleKey}`);
}

describe("导航 latest-wins：最后一次点击获胜（spec D2）", () => {
	beforeEach(() => useToastsStore.setState({ toasts: [] }));

	it("旧 open 迟到不得抢回 active：点击未加载 A → 切到已加载 B → A 才返回", async () => {
		const opened = deferred<SessionMeta>();
		piMock.openSession.mockImplementationOnce(() => opened.promise);
		useSessionsStore.setState({ sessions: [realMeta("b", "/p")], activeSessionId: "b", cwd: "/p" });

		const opening = useSessionsStore.getState().openFromHistory("/p/a.jsonl");
		useSessionsStore.getState().switchSession("b");
		opened.resolve(realMeta("a", "/p"));
		await opening;

		const state = useSessionsStore.getState();
		expect(state.activeSessionId).toBe("b");
		expect(state.cwd).toBe("/p");
		// 旧 open 成功仍可成为「已加载的后台会话」：latest-wins 只限制谁能激活
		expect(state.sessions.map((s) => s.sessionId).sort()).toEqual(["a", "b"]);
	});

	it("连续 open A / C：响应正序或逆序返回，最终都停在最后一次点击的 C", async () => {
		for (const order of ["a-then-c", "c-then-a"] as const) {
			resetStore();
			const a = deferred<SessionMeta>();
			const c = deferred<SessionMeta>();
			piMock.openSession.mockImplementation((args: { filePath: string }) =>
				args.filePath.includes("/a.jsonl") ? a.promise : c.promise,
			);

			const openingA = useSessionsStore.getState().openFromHistory("/p/a.jsonl");
			const openingC = useSessionsStore.getState().openFromHistory("/p/c.jsonl");
			if (order === "a-then-c") {
				a.resolve(realMeta("a", "/p"));
				await openingA;
				c.resolve(realMeta("c", "/p"));
				await openingC;
			} else {
				c.resolve(realMeta("c", "/p"));
				await openingC;
				a.resolve(realMeta("a", "/p"));
				await openingA;
			}

			expect(useSessionsStore.getState().activeSessionId).toBe("c");
		}
	});

	it("无 draft 时 createSession 返回 null（调用方据此中止发送），不发 IPC、不动 active/cwd", async () => {
		useSessionsStore.setState({ sessions: [realMeta("b", "/p")], activeSessionId: "b", cwd: "/p" });

		expect(await useSessionsStore.getState().createSession()).toBeNull();

		expect(piMock.createSession).not.toHaveBeenCalled();
		expect(useSessionsStore.getState().activeSessionId).toBe("b");
		expect(useSessionsStore.getState().cwd).toBe("/p");
	});

	it("fork 迟到不得覆盖后续 switch（新会话进 tabs，但不抢 active）", async () => {
		useSessionsStore.setState({
			sessions: [realMeta("r1", "/p"), realMeta("r2", "/p")],
			activeSessionId: "r1",
			cwd: "/p",
		});
		const forked = deferred<SessionMeta>();
		piMock.forkSession.mockImplementationOnce(() => forked.promise);

		const forking = useSessionsStore.getState().forkSession({ entryId: "e1" });
		useSessionsStore.getState().switchSession("r2");
		forked.resolve(realMeta("f1", "/p"));

		// fork 事实上发生了：仍要返回新 id 供调用方使用
		expect(await forking).toBe("f1");
		const state = useSessionsStore.getState();
		expect(state.activeSessionId).toBe("r2");
		expect(state.sessions.map((s) => s.sessionId)).toContain("f1");
	});

	it("旧 open 失败不得回滚用户的新选择（新选择仍在，且只提示一次）", async () => {
		const opened = deferred<SessionMeta>();
		piMock.openSession.mockImplementationOnce(() => opened.promise);
		useSessionsStore.setState({ sessions: [realMeta("b", "/p")], activeSessionId: "b", cwd: "/p" });

		const opening = useSessionsStore.getState().openFromHistory("/p/a.jsonl");
		useSessionsStore.getState().switchSession("b");
		opened.reject(new Error("open boom"));
		await opening;

		expect(useSessionsStore.getState().activeSessionId).toBe("b");
		expect(useSessionsStore.getState().cwd).toBe("/p");
	});
});

describe("同 sessionFile 的 open single-flight（spec D3）", () => {
	beforeEach(() => useToastsStore.setState({ toasts: [] }));

	it("同一文件双击：只发一次 IPC，bundle 不并发重复装载，最终 active = 该会话", async () => {
		const opened = deferred<SessionMeta>();
		piMock.openSession.mockImplementation(() => opened.promise);

		const first = useSessionsStore.getState().openFromHistory("/p/a.jsonl");
		const second = useSessionsStore.getState().openFromHistory("/p/a.jsonl");
		expect(piMock.openSession).toHaveBeenCalledTimes(1);
		opened.resolve(realMeta("a", "/p"));
		await Promise.all([first, second]);

		expect(useSessionsStore.getState().activeSessionId).toBe("a");
		expect(piMock.getSessionMessages).toHaveBeenCalledTimes(1);
		expect(useSessionsStore.getState().sessions.filter((s) => s.sessionId === "a")).toHaveLength(1);
	});

	it("共享请求失败只 toast 一次（不因调用者数量重复刷屏），且 in-flight 清空可重试", async () => {
		const opened = deferred<SessionMeta>();
		piMock.openSession
			.mockImplementationOnce(() => opened.promise)
			.mockImplementationOnce(() => Promise.resolve(realMeta("a", "/p")));

		const failing = useSessionsStore.getState().openFromHistory("/p/a.jsonl");
		const failingToo = useSessionsStore.getState().openFromHistory("/p/a.jsonl");
		opened.reject(new Error("boom"));
		await Promise.all([failing, failingToo]);

		expect(toastKeys().filter((key) => key === "toast.sessionOpenFailed")).toHaveLength(1);
		expect(useSessionsStore.getState().activeSessionId).toBeNull();

		// settle 后 key 已清：再次点击会重新 open
		await useSessionsStore.getState().openFromHistory("/p/a.jsonl");
		expect(piMock.openSession).toHaveBeenCalledTimes(2);
		expect(useSessionsStore.getState().activeSessionId).toBe("a");
	});

	it("不同文件并发 open 各自独立（single-flight 只按文件去重）", async () => {
		piMock.openSession.mockImplementation((args: { filePath: string }) =>
			Promise.resolve(realMeta(args.filePath.includes("/a.jsonl") ? "a" : "c", "/p")),
		);

		await Promise.all([
			useSessionsStore.getState().openFromHistory("/p/a.jsonl"),
			useSessionsStore.getState().openFromHistory("/p/c.jsonl"),
		]);

		expect(piMock.openSession).toHaveBeenCalledTimes(2);
		expect(
			useSessionsStore
				.getState()
				.sessions.map((s) => s.sessionId)
				.sort(),
		).toEqual(["a", "c"]);
	});
});

describe("incident: events after GC close and immediate selection", () => {
	it("new backend events (sequence restarts at 1) reach the renderer", async () => {
		const id = "incident-reopen";
		useSessionsStore.setState({
			sessions: [realMeta("other", "/fixture"), realMeta(id, "/fixture")],
			activeSessionId: "other",
			cwd: "/fixture",
		});
		useTranscriptStore.getState().applyEvent(id, { type: "pending_messages", pendingMessages: [] });
		const oldToken = beginSessionBaseline(id);
		finishSessionBaseline(id, oldToken, 10000, () => {});
		finishSessionHistory(id);
		const closing = deferred<{ closed: boolean }>();
		piMock.closeSession.mockImplementationOnce(() => closing.promise);
		piMock.openSession.mockResolvedValueOnce(realMeta(id, "/fixture"));
		const unloading = useSessionsStore.getState().unloadSession(id);
		useSessionsStore.getState().switchSession(id);
		closing.resolve({ closed: true });
		expect(await unloading).toEqual({ closed: false });
		expect(piMock.openSession).toHaveBeenCalledWith({ filePath: `/tmp/${id}.jsonl` });
		// Same optimistic UI entry as sending a prompt; backend was recreated so its sequence starts again.
		useTranscriptStore.getState().reserveSend(id);
		let received = 0;
		for (let sequence = 1; sequence <= 5570; sequence++) {
			const event = {
				type: sequence === 5570 ? "agent_settled" : "queue_update",
				aborted: false,
				steering: [],
				followUp: [],
			} as SessionEvent;
			acceptSessionEvent(id, sequence, event, () => {
				received++;
				if (sequence === 5570) useTranscriptStore.getState().applyEvent(id, event);
			});
		}
		expect({ received, active: useTranscriptStore.getState().bySession[id]?.agentActive }).toEqual({
			received: 5570,
			active: false,
		});
	});
});

describe("GC close 在途的选择竞态（spec D5）", () => {
	beforeEach(() => useToastsStore.setState({ toasts: [] }));

	it("close 在途期间选中会话：重开并安装后端基线，保持当前会话", async () => {
		useSessionsStore.setState({
			sessions: [realMeta("a", "/p"), realMeta("b", "/p")],
			activeSessionId: "a",
			cwd: "/p",
		});
		// 重开后以新实例基线为准。
		useTranscriptStore
			.getState()
			.applyEvent("b", { type: "pending_messages", pendingMessages: [pending("kept")] });
		const closing = deferred<{ closed: boolean }>();
		piMock.closeSession.mockImplementationOnce(() => closing.promise);
		piMock.openSession.mockResolvedValueOnce(realMeta("b", "/p"));

		const unloading = useSessionsStore.getState().unloadSession("b");
		useSessionsStore.getState().switchSession("b");
		// R01-C: explicit inconsistent seed probes whether backend reopening repairs the cwd mirror.
		useSessionsStore.setState({ cwd: "/stale/gc-reopen" });
		expect(useSessionsStore.getState().cwd).toBe("/stale/gc-reopen");
		expect(useSessionsStore.getState().cwd).not.toBe(
			useSessionsStore.getState().sessions.find((s) => s.sessionId === "b")?.cwd,
		);
		closing.resolve({ closed: true });
		const result = await unloading;

		// 后端已关又重建 → GC 这一轮视为「没卸成」，而不是让 renderer 删掉用户刚选的会话
		expect(result).toEqual({ closed: false });
		expect(piMock.openSession).toHaveBeenCalledWith({ filePath: "/tmp/b.jsonl" });
		const state = useSessionsStore.getState();
		expect(state.activeSessionId).toBe("b");
		expect(state.sessions.map((s) => s.sessionId)).toEqual(["a", "b"]);
		expect(useTranscriptStore.getState().bySession.b?.pendingMessages).toEqual([]);
		// Characteristic: this path reloads backend/meta only, and currently does not repair
		// a manually inconsistent cwd mirror. Ticket 10 must decide the projection/commit behavior.
		expect(state.sessions.find((s) => s.sessionId === state.activeSessionId)?.cwd).toBe("/p");
		expect(state.cwd).toBe("/p");
		expect(state.cwd).toBe(selectActiveCwd(state));
	});

	it("close 在途期间用户切到别处：正常卸载（closed:true、条目移除，不 reopen）", async () => {
		useSessionsStore.setState({
			sessions: [realMeta("a", "/p"), realMeta("b", "/p")],
			activeSessionId: "a",
			cwd: "/p",
		});
		const closing = deferred<{ closed: boolean }>();
		piMock.closeSession.mockImplementationOnce(() => closing.promise);

		const unloading = useSessionsStore.getState().unloadSession("b");
		useSessionsStore.getState().switchSession("a");
		closing.resolve({ closed: true });

		expect(await unloading).toEqual({ closed: true });
		expect(piMock.openSession).not.toHaveBeenCalled();
		expect(useSessionsStore.getState().sessions.map((s) => s.sessionId)).toEqual(["a"]);
	});

	it("reopen 后以新后端基线为准，不恢复旧界面权限", async () => {
		useSessionsStore.setState({
			sessions: [realMeta("a", "/p"), realMeta("b", "/p")],
			activeSessionId: "a",
			cwd: "/p",
			permissionModes: { b: "fullAccess" },
		});
		const closing = deferred<{ closed: boolean }>();
		piMock.closeSession.mockImplementationOnce(() => closing.promise);
		piMock.openSession.mockResolvedValueOnce(realMeta("b", "/p"));
		// b 已有 transcript（真实场景：它是被 GC 判定可卸的已打开会话）→ 切换不触发懒加载
		useTranscriptStore
			.getState()
			.applyEvent("b", { type: "pending_messages", pendingMessages: [pending("kept")] });

		const unloading = useSessionsStore.getState().unloadSession("b");
		useSessionsStore.getState().switchSession("b");
		closing.resolve({ closed: true });
		const result = await unloading;

		expect(result).toEqual({ closed: false });
		expect(piMock.setPermissionMode).not.toHaveBeenCalled();
		expect(useSessionsStore.getState().permissionModes.b).toBeUndefined();
	});

	it("reopen 后不进行额外权限写入或显示过时权限", async () => {
		useSessionsStore.setState({
			sessions: [realMeta("a", "/p"), realMeta("b", "/p")],
			activeSessionId: "a",
			cwd: "/p",
			permissionModes: { b: "fullAccess" },
		});
		const closing = deferred<{ closed: boolean }>();
		piMock.closeSession.mockImplementationOnce(() => closing.promise);
		piMock.openSession.mockResolvedValueOnce(realMeta("b", "/p"));
		useTranscriptStore
			.getState()
			.applyEvent("b", { type: "pending_messages", pendingMessages: [pending("kept")] });

		const unloading = useSessionsStore.getState().unloadSession("b");
		useSessionsStore.getState().switchSession("b");
		closing.resolve({ closed: true });
		const result = await unloading;

		// 后端会话已重建成功 → GC 仍视为没卸成；但不能因此把后端真值（default）藏在 UI 后面
		expect(result).toEqual({ closed: false });
		expect(useSessionsStore.getState().permissionModes.b).toBeUndefined();
		expect(piMock.setPermissionMode).not.toHaveBeenCalled();
		expect(useSessionsStore.getState().sessions.map((s) => s.sessionId)).toEqual(["a", "b"]);
	});

	it("reopen 失败：不留幽灵 active（按正常关闭清理并显形提示）", async () => {
		useSessionsStore.setState({
			sessions: [realMeta("a", "/p"), realMeta("b", "/p")],
			activeSessionId: "a",
			cwd: "/p",
		});
		const closing = deferred<{ closed: boolean }>();
		piMock.closeSession.mockImplementationOnce(() => closing.promise);
		piMock.openSession.mockRejectedValueOnce(new Error("reopen boom"));

		const unloading = useSessionsStore.getState().unloadSession("b");
		useSessionsStore.getState().switchSession("b");
		closing.resolve({ closed: true });
		const result = await unloading;

		expect(result).toEqual({ closed: true });
		const state = useSessionsStore.getState();
		expect(state.sessions.map((s) => s.sessionId)).toEqual(["a"]);
		expect(state.activeSessionId).toBe("a");
		expect(toastKeys()).toContain("toast.sessionOpenFailed");
	});

	it("reopen 在途期间用户又切走：不得抢回 active（恢复不是新的用户导航）", async () => {
		useSessionsStore.setState({
			sessions: [realMeta("a", "/p"), realMeta("b", "/p"), realMeta("c", "/p")],
			activeSessionId: "a",
			cwd: "/p",
		});
		const closing = deferred<{ closed: boolean }>();
		const reopening = deferred<SessionMeta>();
		piMock.closeSession.mockImplementationOnce(() => closing.promise);
		piMock.openSession.mockImplementationOnce(() => reopening.promise);

		const unloading = useSessionsStore.getState().unloadSession("b");
		useSessionsStore.getState().switchSession("b");
		closing.resolve({ closed: true });
		await vi.waitFor(() => expect(piMock.openSession).toHaveBeenCalledTimes(1));
		useSessionsStore.getState().switchSession("c");
		useSessionsStore.setState({ cwd: "/stale/current-c" });
		const members = useSessionWorkspaceStore.getState().members;
		reopening.resolve(realMeta("b", "/new-b"));

		expect(await unloading).toEqual({ closed: false });
		expect(useSessionsStore.getState().activeSessionId).toBe("c");
		expect(useSessionsStore.getState().cwd).toBe("/p");
		expect(useSessionsStore.getState().cwd).toBe(selectActiveCwd(useSessionsStore.getState()));
		expect(useSessionWorkspaceStore.getState().members).toBe(members);
	});
});

// ---------------------------------------------------------------------------
// 阶段 0/1 契约（spec singleton-draft-subagent-nav §5）：
// ① 新会话 = renderer 全局唯一 draft（`activeSessionId === null`），不再有伪 SessionMeta 占位条目；
// ② 点击「＋」最多激活/创建一个 draft，已有 draft 必须保留内容与配置；
// ③ 首条消息 promotion：吃 draft 入口快照 + single-flight + latest-wins + 失败保留。
// ---------------------------------------------------------------------------

describe("单例新会话 draft（newSessionDraft）", () => {
	it("activateNewSessionDraft 不往 sessions 加条目：draft 只是 renderer 编辑态", () => {
		useSessionsStore.setState({ cwd: "/proj/a" });
		useSessionsStore.getState().activateNewSessionDraft();
		const state = useSessionsStore.getState();
		expect(state.sessions).toEqual([]);
		expect(state.activeSessionId).toBeNull();
		expect(state.newSessionDraft?.cwd).toBe("/proj/a");
		expect(state.newSessionDraft?.permissionMode).toBe("default");
		expect(piMock.createSession).not.toHaveBeenCalled();
	});

	it("激活 draft 即前置项目信任决策（结果落 trust.json，斜杠命令/需求转正直接命中缓存）", () => {
		useSessionsStore.setState({ cwd: "/proj/a" });
		useSessionsStore.getState().activateNewSessionDraft();
		expect(piMock.ensureProjectTrust).toHaveBeenCalledWith({ cwd: "/proj/a" });
	});

	it("从当前真实会话快照 cwd/model/thinking/permission（全局最近值是另一套，不得采用）", () => {
		useSessionsStore.setState({
			sessions: [
				{ ...realMeta("a", "/proj/alpha"), model: { provider: "pA", modelId: "mA" }, thinkingLevel: "high" },
			],
			activeSessionId: "a",
			cwd: "/proj/alpha",
			modelPreferencesByEnvironment: {
				[environmentKey(LOCAL_ENVIRONMENT)]: {
					lastUsedModel: { provider: "pB", modelId: "mB" },
					lastUsedThinkingLevel: "low",
				},
			},
			permissionModes: { a: "fullAccess" },
		});
		useSessionsStore.getState().activateNewSessionDraft();
		const draft = useSessionsStore.getState().newSessionDraft;
		expect(draft?.cwd).toBe("/proj/alpha");
		expect(draft?.model).toEqual({ provider: "pA", modelId: "mA" });
		expect(draft?.thinkingLevel).toBe("high");
		expect(draft?.permissionMode).toBe("fullAccess");
	});

	it("已有后台 draft 时从真实会话点「＋」：配置改用当前会话快照，输入内容仍保留", () => {
		useSessionsStore.setState({ cwd: "/proj/old" });
		useSessionsStore.getState().activateNewSessionDraft();
		useSessionsStore.getState().setDraftCwd("/proj/old-draft");
		useDraftStore
			.getState()
			.updateDraft(NEW_SESSION_DRAFT_KEY, (d) => ({ ...d, document: composerDocumentFromText("半包需求") }));
		useSessionsStore.setState({
			sessions: [
				{
					...realMeta("r1", "/proj/current"),
					model: { provider: "current-provider", modelId: "current-model" },
					thinkingLevel: "high",
				},
			],
			activeSessionId: "r1",
			cwd: "/proj/current",
			permissionModes: { r1: "fullAccess" },
		});

		useSessionsStore.getState().activateNewSessionDraft();

		const state = useSessionsStore.getState();
		expect(state.activeSessionId).toBeNull();
		expect(state.cwd).toBe("/proj/current");
		expect(state.newSessionDraft).toMatchObject({
			cwd: "/proj/current",
			model: { provider: "current-provider", modelId: "current-model" },
			thinkingLevel: "high",
			permissionMode: "fullAccess",
		});
		expect(state.sessions.map((s) => s.sessionId)).toEqual(["r1"]);
		expect(
			useDraftStore
				.getState()
				.bySession[NEW_SESSION_DRAFT_KEY]?.document.parts.map((p) => (p.type === "text" ? p.text : ""))
				.join(""),
		).toBe("半包需求");
	});

	it("项目行新建：复用全局 draft，只改投 cwd，配置与输入内容都保留", () => {
		useSessionsStore.setState({ cwd: "/proj/a" });
		useSessionsStore.getState().activateNewSessionDraft();
		useSessionsStore.getState().setDraftPermissionMode("fullAccess");
		useSessionsStore.setState((state) => ({
			newSessionDraft: state.newSessionDraft
				? {
						...state.newSessionDraft,
						model: { provider: "p", modelId: "m" },
						thinkingLevel: "high",
					}
				: null,
		}));
		useDraftStore.getState().updateDraft(NEW_SESSION_DRAFT_KEY, (draft) => ({
			...draft,
			document: {
				version: 1,
				parts: [
					{ type: "text", text: "保留这段需求" },
					{ type: "file", path: "/proj/a/src/a.ts", label: "src/a.ts" },
				],
			},
		}));

		const beforeGeneration = useSessionsStore.getState().newSessionDraft?.generation;
		useSessionsStore.getState().activateNewSessionDraftForCwd("/proj/b");

		const state = useSessionsStore.getState();
		expect(state.activeSessionId).toBeNull();
		expect(state.cwd).toBe("/proj/b");
		expect(state.newSessionDraft).toMatchObject({
			cwd: "/proj/b",
			model: { provider: "p", modelId: "m" },
			thinkingLevel: "high",
			permissionMode: "fullAccess",
		});
		expect(state.newSessionDraft?.generation).not.toBe(beforeGeneration);
		expect(useDraftStore.getState().bySession[NEW_SESSION_DRAFT_KEY]).toMatchObject({
			document: {
				version: 1,
				parts: [
					{ type: "text", text: "保留这段需求" },
					{ type: "file", path: "/proj/a/src/a.ts", label: "src/a.ts" },
				],
			},
		});
		expect(piMock.ensureProjectTrust).toHaveBeenCalledWith({ cwd: "/proj/b" });
		expect(piMock.createSession).not.toHaveBeenCalled();
	});

	it("项目行新建：当前没有 draft 时按指定 cwd 创建一份，并继承真实会话模型", () => {
		useSessionsStore.setState({
			sessions: [
				{ ...realMeta("r1", "/proj/a"), model: { provider: "p", modelId: "m" }, thinkingLevel: "high" },
			],
			activeSessionId: "r1",
			cwd: "/proj/a",
			newSessionDraft: null,
		});

		useSessionsStore.getState().activateNewSessionDraftForCwd("/proj/b");

		const state = useSessionsStore.getState();
		expect(state.activeSessionId).toBeNull();
		expect(state.newSessionDraft).toMatchObject({
			cwd: "/proj/b",
			model: { provider: "p", modelId: "m" },
			thinkingLevel: "high",
		});
	});

	it("项目行改投是最新导航：旧 cwd 的 promotion 迟到不得覆盖新 draft 或抢回焦点", async () => {
		useSessionsStore.setState({ cwd: "/proj/a" });
		useSessionsStore.getState().activateNewSessionDraft();
		const creating = deferred<SessionMeta>();
		piMock.createSession.mockImplementationOnce(() => creating.promise);
		const oldPromotion = useSessionsStore.getState().createSession();

		useSessionsStore.getState().activateNewSessionDraftForCwd("/proj/b");
		const newGeneration = useSessionsStore.getState().newSessionDraft?.generation;
		creating.resolve(realMeta("old-created", "/proj/a"));
		expect(await oldPromotion).toBe("old-created");

		const state = useSessionsStore.getState();
		expect(state.activeSessionId).toBeNull();
		expect(state.cwd).toBe("/proj/b");
		expect(state.newSessionDraft?.cwd).toBe("/proj/b");
		expect(state.newSessionDraft?.generation).toBe(newGeneration);
		expect(state.sessions.map((session) => session.sessionId)).toContain("old-created");
	});

	it("draft 输入内容（文字/图片/slash/引用）挂在全局新会话草稿键上，再次激活不重置", () => {
		useSessionsStore.setState({ cwd: "/proj/a" });
		const draftStore = useDraftStore.getState();
		draftStore.updateDraft(NEW_SESSION_DRAFT_KEY, () => ({
			document: composerDocumentFromText("接着上一句"),
			images: [{ data: "AAAA", mimeType: "image/png" }],
			slashCommand: "compact",
			quotes: ["引用段落"],
		}));

		useSessionsStore.getState().activateNewSessionDraft();
		expect(useDraftStore.getState().bySession[NEW_SESSION_DRAFT_KEY]).toEqual({
			document: composerDocumentFromText("接着上一句"),
			images: [{ data: "AAAA", mimeType: "image/png" }],
			slashCommand: "compact",
			quotes: ["引用段落"],
		});

		useSessionsStore.getState().activateNewSessionDraft();
		expect(
			useDraftStore
				.getState()
				.bySession[NEW_SESSION_DRAFT_KEY]?.document.parts.map((p) => (p.type === "text" ? p.text : ""))
				.join(""),
		).toBe("接着上一句");
	});

	it("无 cwd 也能进入 draft（newSessionDraft.cwd === null，不静默 no-op）", () => {
		useSessionsStore.getState().activateNewSessionDraft();
		expect(useSessionsStore.getState().newSessionDraft?.cwd).toBeNull();
		expect(useSessionsStore.getState().activeSessionId).toBeNull();
	});

	it("draft 权限模式写在 draft 配置里：不占 permissionModes map、不调 IPC", () => {
		useSessionsStore.getState().activateNewSessionDraft();
		useSessionsStore.getState().setDraftPermissionMode("fullAccess");
		expect(useSessionsStore.getState().newSessionDraft?.permissionMode).toBe("fullAccess");
		expect(useSessionsStore.getState().permissionModes).toEqual({});
		expect(piMock.setPermissionMode).not.toHaveBeenCalled();
	});

	it("真实会话里改模型/思考：不得覆盖后台那份 draft 快照（单例 draft 跨会话存活）", async () => {
		// 先在 draft 页配好一套
		useSessionsStore.setState({ cwd: "/proj/a" });
		useSessionsStore.getState().activateNewSessionDraft();
		useSessionsStore.getState().setDraftCwd("/proj/b");
		await useSessionsStore.getState().setCurrentModel("pDraft", "mDraft");
		await useSessionsStore.getState().setThinkingLevel("low");
		const before = useSessionsStore.getState().newSessionDraft;
		expect(before?.cwd).toBe("/proj/b");

		// 切到真实会话，在那里改模型/思考
		useSessionsStore.setState({
			sessions: [
				{ ...realMeta("r1", "/proj/a"), model: { provider: "p1", modelId: "m1" }, thinkingLevel: "medium" },
			],
			activeSessionId: "r1",
			cwd: "/proj/a",
		});
		await useSessionsStore.getState().setCurrentModel("p2", "m2");
		await useSessionsStore.getState().setThinkingLevel("high");

		expect(useSessionsStore.getState().sessions[0]?.model).toEqual({ provider: "p2", modelId: "m2" });
		expect(useSessionsStore.getState().sessions[0]?.thinkingLevel).toBe("high");
		expect(useSessionsStore.getState().newSessionDraft).toEqual(before);
	});

	it("冷启动：无会话快照时 thinking 不算「已定」，loadModels 用持久化偏好回填（占位 medium 不得锁死）", async () => {
		piMock.listModels.mockImplementation(() =>
			Promise.resolve([
				{
					provider: "deepseek",
					providerName: "DeepSeek",
					id: "v4",
					label: "V4",
					authed: true,
					thinkingLevels: ["low", "medium", "high"],
				},
			]),
		);
		piMock.loadUiState.mockImplementation(() =>
			Promise.resolve({
				lastUsedModel: { provider: "deepseek", modelId: "v4" },
				lastUsedThinkingLevel: "high",
			}),
		);
		// 冷启动：模型列表还没回来，lastUsedThinkingLevel 只是占位 medium
		useSessionsStore.getState().activateNewSessionDraft();
		expect(useSessionsStore.getState().newSessionDraft?.thinkingLevel).toBe("medium");

		await useSessionsStore.getState().loadModels();

		const draft = useSessionsStore.getState().newSessionDraft;
		expect(draft?.thinkingLevel).toBe("high");
		expect(draft?.model).toEqual({ provider: "deepseek", modelId: "v4" });
	});

	it("开机的空 draft（cwd === null）→ 先打开真实会话 → 点「＋」：继承当前会话项目，不空着", () => {
		// 开机那份：没有 lastCwd，cwd 为空
		useSessionsStore.setState({ cwd: null });
		useSessionsStore.getState().activateNewSessionDraft();
		expect(useSessionsStore.getState().newSessionDraft?.cwd).toBeNull();

		// 用户先从历史打开一个真实会话
		useSessionsStore.setState({
			sessions: [realMeta("h1", "/proj/from-history")],
			activeSessionId: "h1",
			cwd: "/proj/from-history",
		});
		useSessionsStore.getState().switchSession("h1");

		useSessionsStore.getState().activateNewSessionDraft();

		const state = useSessionsStore.getState();
		expect(state.activeSessionId).toBeNull();
		expect(state.newSessionDraft?.cwd).toBe("/proj/from-history");
		expect(state.cwd).toBe("/proj/from-history");
		expect(piMock.ensureProjectTrust).toHaveBeenCalledWith({ cwd: "/proj/from-history" });
	});

	it("未选项目的 draft（cwd === null）接受「＋」/启动传进来的起点 cwd，已选的仍不覆盖", () => {
		useSessionsStore.setState({ cwd: null });
		useSessionsStore.getState().activateNewSessionDraft();
		expect(useSessionsStore.getState().newSessionDraft?.cwd).toBeNull();

		// 初始化/补种出来的 draft 还没选项目：接受起点（App 启动种 lastCwd 走的就是这条）
		useSessionsStore.getState().activateNewSessionDraft("/proj/fromLastCwd");
		expect(useSessionsStore.getState().newSessionDraft?.cwd).toBe("/proj/fromLastCwd");
		expect(piMock.ensureProjectTrust).toHaveBeenCalledWith({ cwd: "/proj/fromLastCwd" });

		// 已经选过的目录不被冲掉
		useSessionsStore.getState().activateNewSessionDraft("/proj/other");
		expect(useSessionsStore.getState().newSessionDraft?.cwd).toBe("/proj/fromLastCwd");
	});

	it("draft 态切换模型/思考深度：只改 draft 配置与最近使用偏好，不调后端", async () => {
		useSessionsStore.getState().activateNewSessionDraft();
		await useSessionsStore.getState().setCurrentModel("p", "m");
		await useSessionsStore.getState().setThinkingLevel("high");
		expect(piMock.setModel).not.toHaveBeenCalled();
		expect(piMock.setThinkingLevel).not.toHaveBeenCalled();
		expect(useSessionsStore.getState().newSessionDraft?.model).toEqual({ provider: "p", modelId: "m" });
		expect(useSessionsStore.getState().newSessionDraft?.thinkingLevel).toBe("high");
		expect(useSessionsStore.getState().lastUsedModel).toEqual({ provider: "p", modelId: "m" });
		expect(useSessionsStore.getState().lastUsedThinkingLevel).toBe("high");
	});

	it("初始 draft 无可继承模型：loadModels 补最近（或首个可用）模型", async () => {
		piMock.listModels.mockImplementation(() =>
			Promise.resolve([
				{ provider: "deepseek", providerName: "DeepSeek", id: "v4", label: "V4", authed: true },
			]),
		);
		piMock.loadUiState.mockImplementation(() =>
			Promise.resolve({ lastUsedModel: { provider: "deepseek", modelId: "v4" } }),
		);

		useSessionsStore.getState().activateNewSessionDraft();
		expect(useSessionsStore.getState().newSessionDraft?.model).toBeNull();

		await useSessionsStore.getState().loadModels();

		expect(useSessionsStore.getState().newSessionDraft?.model).toEqual({
			provider: "deepseek",
			modelId: "v4",
		});
	});

	it("draft 已从当前会话继承模型：loadModels 不得改成「全局最近」那一个", async () => {
		// A = 当前会话的模型（draft 继承它），B = 全局最近值；两个都是列表里的合法模型，
		// 这样才只验证「快照优先于全局最近」，不搅进「失效模型回退」语义。
		piMock.listModels.mockImplementation(() =>
			Promise.resolve([
				{ provider: "pA", providerName: "ProviderA", id: "mA", label: "Model A", authed: true },
				{ provider: "deepseek", providerName: "DeepSeek", id: "v4", label: "V4", authed: true },
			]),
		);
		piMock.loadUiState.mockImplementation(() =>
			Promise.resolve({ lastUsedModel: { provider: "deepseek", modelId: "v4" } }),
		);
		useSessionsStore.setState({
			sessions: [
				{ ...realMeta("a", "/proj/a"), model: { provider: "pA", modelId: "mA" }, thinkingLevel: "high" },
			],
			activeSessionId: "a",
			cwd: "/proj/a",
		});

		useSessionsStore.getState().activateNewSessionDraft();
		await useSessionsStore.getState().loadModels();

		expect(useSessionsStore.getState().newSessionDraft?.model).toEqual({ provider: "pA", modelId: "mA" });
	});

	it("用户已在 draft 上改过思考档位：loadModels 仍补空模型，但不得覆盖该档位", async () => {
		piMock.listModels.mockImplementation(() =>
			Promise.resolve([
				{
					provider: "deepseek",
					providerName: "DeepSeek",
					id: "v4",
					label: "V4",
					authed: true,
					thinkingLevels: ["low", "medium", "high"],
				},
			]),
		);
		piMock.loadUiState.mockImplementation(() =>
			Promise.resolve({
				lastUsedModel: { provider: "deepseek", modelId: "v4" },
				lastUsedThinkingLevel: "low",
			}),
		);

		useSessionsStore.getState().activateNewSessionDraft();
		await useSessionsStore.getState().setThinkingLevel("high");

		await useSessionsStore.getState().loadModels();

		// dirty 必须分字段：改过思考不等于改过模型——模型仍要按默认补齐，思考选择不被回写
		expect(useSessionsStore.getState().newSessionDraft?.model).toEqual({
			provider: "deepseek",
			modelId: "v4",
		});
		expect(useSessionsStore.getState().newSessionDraft?.thinkingLevel).toBe("high");
	});
});

describe("promotion：首条消息把 draft 转成真实会话", () => {
	beforeEach(() => useToastsStore.setState({ toasts: [] }));

	it("创建期间的新编辑随原草稿转正，不留在下一张新会话页", async () => {
		const created = deferred<SessionMeta>();
		piMock.createSession.mockImplementationOnce(() => created.promise);
		useSessionsStore.getState().activateNewSessionDraft("/proj/a");
		const promoting = useSessionsStore.getState().createSession();
		const next = composerDocumentFromText("等待期间的新输入");
		useDraftStore.getState().updateDraft(NEW_SESSION_DRAFT_KEY, (d) => ({ ...d, document: next }));
		created.resolve(realMeta("new-1", "/proj/a"));
		await promoting;
		expect(useDraftStore.getState().bySession["new-1"]?.document).toEqual(next);
		expect(useDraftStore.getState().bySession[NEW_SESSION_DRAFT_KEY]).toBeUndefined();
	});

	it("创建期间改投其他项目：迟到转正不移动新代次的草稿", async () => {
		const created = deferred<SessionMeta>();
		piMock.createSession.mockImplementationOnce(() => created.promise);
		useSessionsStore.getState().activateNewSessionDraft("/proj/a");
		const promoting = useSessionsStore.getState().createSession();
		useSessionsStore.getState().activateNewSessionDraftForCwd("/proj/b");
		const next = composerDocumentFromText("属于项目 B");
		useDraftStore.getState().updateDraft(NEW_SESSION_DRAFT_KEY, (d) => ({ ...d, document: next }));
		created.resolve(realMeta("new-1", "/proj/a"));
		await promoting;
		expect(useDraftStore.getState().bySession["new-1"]).toBeUndefined();
		expect(useDraftStore.getState().bySession[NEW_SESSION_DRAFT_KEY]?.document).toEqual(next);
		expect(useSessionsStore.getState().activeSessionId).toBeNull();
	});

	it("用 draft 快照创建：当前会话模型 A 优先于全局最近 B", async () => {
		piMock.createSession.mockResolvedValue(realMeta("new-1", "/proj/alpha"));
		useSessionsStore.setState({
			sessions: [
				{ ...realMeta("a", "/proj/alpha"), model: { provider: "pA", modelId: "mA" }, thinkingLevel: "high" },
			],
			activeSessionId: "a",
			cwd: "/proj/alpha",
			modelPreferencesByEnvironment: {
				[environmentKey(LOCAL_ENVIRONMENT)]: {
					lastUsedModel: { provider: "pB", modelId: "mB" },
					lastUsedThinkingLevel: "low",
				},
			},
		});
		useSessionsStore.getState().activateNewSessionDraft();

		expect(await useSessionsStore.getState().createSession()).toBe("new-1");

		expect(piMock.createSession).toHaveBeenCalledTimes(1);
		expect(piMock.createSession).toHaveBeenCalledWith({
			options: { cwd: "/proj/alpha", provider: "pA", modelId: "mA", thinkingLevel: "high" },
		});
		const state = useSessionsStore.getState();
		expect(state.newSessionDraft).toBeNull();
		expect(state.sessions.map((s) => s.sessionId)).toEqual(["a", "new-1"]);
		expect(state.activeSessionId).toBe("new-1");
		expect(state.cwd).toBe("/proj/alpha");
		expect(isHistoryReady("new-1")).toBe(true); // 新会话的历史底座天然为空
		expect(piMock.markSessionHistoryReady).toHaveBeenCalledWith({
			sessionId: "new-1",
			hydrationToken: "open:new-1",
		});
	});

	it("并发两次（发送 + 命令）共享一次 pi.createSession，返回同一个 id", async () => {
		const created = deferred<SessionMeta>();
		piMock.createSession.mockImplementationOnce(() => created.promise);
		useSessionsStore.setState({ cwd: "/proj/a" });
		useSessionsStore.getState().activateNewSessionDraft();

		const first = useSessionsStore.getState().createSession();
		const second = useSessionsStore.getState().createSession();
		expect(piMock.createSession).toHaveBeenCalledTimes(1);
		created.resolve(realMeta("new-1", "/proj/a"));

		expect(await first).toBe("new-1");
		expect(await second).toBe("new-1");
		expect(useSessionsStore.getState().sessions.filter((s) => s.sessionId === "new-1")).toHaveLength(1);
	});

	it("创建失败：draft 与配置、输入内容完整保留，重试会重新发 IPC", async () => {
		piMock.createSession
			.mockRejectedValueOnce(new Error("boom"))
			.mockResolvedValueOnce(realMeta("new-1", "/proj/a"));
		useSessionsStore.getState().activateNewSessionDraft("/proj/a");
		useSessionsStore.getState().setDraftPermissionMode("fullAccess");
		useDraftStore
			.getState()
			.updateDraft(NEW_SESSION_DRAFT_KEY, (d) => ({ ...d, document: composerDocumentFromText("别丢了我") }));

		expect(await useSessionsStore.getState().createSession()).toBeNull();

		const afterFail = useSessionsStore.getState();
		expect(afterFail.newSessionDraft?.cwd).toBe("/proj/a");
		expect(afterFail.newSessionDraft?.permissionMode).toBe("fullAccess");
		expect(afterFail.activeSessionId).toBeNull();
		expect(
			useDraftStore
				.getState()
				.bySession[NEW_SESSION_DRAFT_KEY]?.document.parts.map((p) => (p.type === "text" ? p.text : ""))
				.join(""),
		).toBe("别丢了我");
		expect(toastKeys()).toContain("toast.sessionCreateFailed");

		expect(await useSessionsStore.getState().createSession()).toBe("new-1");
		expect(piMock.createSession).toHaveBeenCalledTimes(2);
	});

	it("创建在途时用户切走：真实 meta 仍进 sessions 且 draft 被消费，但不抢 active/cwd", async () => {
		const created = deferred<SessionMeta>();
		piMock.createSession.mockImplementationOnce(() => created.promise);
		useSessionsStore.setState({ sessions: [realMeta("b", "/proj/b")], activeSessionId: "b", cwd: "/proj/b" });
		useSessionsStore.getState().activateNewSessionDraft("/proj/a");

		const promoting = useSessionsStore.getState().createSession();
		useSessionsStore.getState().switchSession("b");
		created.resolve(realMeta("new-1", "/proj/a"));

		expect(await promoting).toBe("new-1");
		const state = useSessionsStore.getState();
		expect(state.activeSessionId).toBe("b");
		expect(state.cwd).toBe("/proj/b");
		expect(state.sessions.map((s) => s.sessionId)).toContain("new-1");
		expect(state.newSessionDraft).toBeNull();
	});

	it("draft 非 default 权限模式：创建成功后应用到新会话", async () => {
		piMock.createSession.mockResolvedValue(realMeta("new-1", "/proj/a"));
		useSessionsStore.getState().activateNewSessionDraft("/proj/a");
		useSessionsStore.getState().setDraftPermissionMode("fullAccess");

		await useSessionsStore.getState().createSession();

		expect(piMock.setPermissionMode).toHaveBeenCalledWith({ sessionId: "new-1", mode: "fullAccess" });
		expect(useSessionsStore.getState().permissionModes["new-1"]).toBe("fullAccess");
	});

	it("draft.cwd === null：返回 null 且不发 IPC（等用户在项目选择器里选目录）", async () => {
		useSessionsStore.getState().activateNewSessionDraft();

		expect(await useSessionsStore.getState().createSession()).toBeNull();

		expect(piMock.createSession).not.toHaveBeenCalled();
		expect(useSessionsStore.getState().newSessionDraft?.cwd).toBeNull();
		expect(useSessionsStore.getState().activeSessionId).toBeNull();
	});

	it("D1 已消费、还在等权限 IPC 时新建 D2：D2 必须另发一次 create 并返回 D2 的 id", async () => {
		const first = deferred<SessionMeta>();
		const second = deferred<SessionMeta>();
		const permission = deferred<void>();
		piMock.createSession
			.mockImplementationOnce(() => first.promise)
			.mockImplementationOnce(() => second.promise);
		piMock.setPermissionMode.mockImplementationOnce(() => permission.promise);

		// D1：选 fullAccess，好让 promotion 在 meta 落地后还卡在权限 IPC 上
		useSessionsStore.setState({ cwd: "/proj/a" });
		useSessionsStore.getState().activateNewSessionDraft("/proj/a");
		useSessionsStore.getState().setDraftPermissionMode("fullAccess");
		const promoting1 = useSessionsStore.getState().createSession();

		first.resolve(realMeta("new-1", "/proj/a"));
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(useSessionsStore.getState().newSessionDraft).toBeNull(); // D1 已消费，仍卡在权限 IPC

		// 用户点「＋」建 D2 并发送
		useSessionsStore.getState().activateNewSessionDraft("/proj/b");
		expect(useSessionsStore.getState().newSessionDraft?.cwd).toBe("/proj/b");
		const promoting2 = useSessionsStore.getState().createSession();

		expect(piMock.createSession).toHaveBeenCalledTimes(2);
		second.resolve(realMeta("new-2", "/proj/b"));
		expect(await promoting2).toBe("new-2");

		permission.resolve();
		expect(await promoting1).toBe("new-1");
		expect(useSessionsStore.getState().activeSessionId).toBe("new-2");
	});

	it("权限档位按**入口快照**冻结：创建在途时改 draft 档位，不影响已发出的这一次转正", async () => {
		const created = deferred<SessionMeta>();
		piMock.createSession.mockImplementationOnce(() => created.promise);
		useSessionsStore.setState({ cwd: "/proj/a" });
		useSessionsStore.getState().activateNewSessionDraft("/proj/a");
		useSessionsStore.getState().setDraftPermissionMode("fullAccess");
		const promoting = useSessionsStore.getState().createSession();

		// 创建在途：用户把 draft 档位改回 default（入口快照已冻结，本次仍按 fullAccess）
		useSessionsStore.getState().setDraftPermissionMode("default");
		created.resolve(realMeta("new-1", "/proj/a"));

		expect(await promoting).toBe("new-1");
		expect(piMock.setPermissionMode).toHaveBeenCalledWith({ sessionId: "new-1", mode: "fullAccess" });
	});

	it("promotion 在途时再点「＋」：复用同一 draft、不产生第二次 create、不覆盖配置与内容", async () => {
		const created = deferred<SessionMeta>();
		piMock.createSession.mockImplementationOnce(() => created.promise);
		useSessionsStore.setState({ cwd: "/proj/a" });
		useSessionsStore.getState().activateNewSessionDraft();
		useSessionsStore.getState().setDraftPermissionMode("fullAccess");
		useDraftStore
			.getState()
			.updateDraft(NEW_SESSION_DRAFT_KEY, (d) => ({ ...d, document: composerDocumentFromText("首条消息") }));

		const promoting = useSessionsStore.getState().createSession();
		useSessionsStore.getState().activateNewSessionDraft("/proj/other");

		// 同一份 draft：cwd / 权限模式 / 内容都不被重置
		expect(useSessionsStore.getState().newSessionDraft?.cwd).toBe("/proj/a");
		expect(useSessionsStore.getState().newSessionDraft?.permissionMode).toBe("fullAccess");
		expect(
			useDraftStore
				.getState()
				.bySession[NEW_SESSION_DRAFT_KEY]?.document.parts.map((p) => (p.type === "text" ? p.text : ""))
				.join(""),
		).toBe("首条消息");
		expect(piMock.createSession).toHaveBeenCalledTimes(1);

		created.resolve(realMeta("new-1", "/proj/a"));
		expect(await promoting).toBe("new-1");
		// 在途 re-activate 不是新的用户导航：转正成功后仍要落在新会话上
		expect(useSessionsStore.getState().activeSessionId).toBe("new-1");
		expect(useSessionsStore.getState().newSessionDraft).toBeNull();
	});
});

describe("不变式：新会话页（active === null）必须有可用 draft", () => {
	it("关闭最后一个会话 → 立刻补一份 draft（起步快照取刚关掉的那个会话）", async () => {
		useSessionsStore.setState({
			sessions: [
				{
					...realMeta("only", "/proj/only"),
					model: { provider: "pX", modelId: "mX" },
					thinkingLevel: "high",
				},
			],
			activeSessionId: "only",
			cwd: "/proj/only",
			newSessionDraft: null,
		});

		await useSessionsStore.getState().closeSession("only");

		const state = useSessionsStore.getState();
		expect(state.activeSessionId).toBeNull();
		expect(state.newSessionDraft?.cwd).toBe("/proj/only");
		expect(state.newSessionDraft?.model).toEqual({ provider: "pX", modelId: "mX" });
		expect(state.newSessionDraft?.thinkingLevel).toBe("high");
	});

	it("已有后台 draft 时关掉最后一个会话：保留原 draft，不拿被关会话覆盖", async () => {
		useSessionsStore.setState({ cwd: "/proj/draft" });
		useSessionsStore.getState().activateNewSessionDraft();
		const draft = useSessionsStore.getState().newSessionDraft;
		useSessionsStore.setState({
			sessions: [realMeta("only", "/proj/only")],
			activeSessionId: "only",
			cwd: "/proj/only",
		});

		await useSessionsStore.getState().closeSession("only");

		const state = useSessionsStore.getState();
		expect(state.activeSessionId).toBeNull();
		expect(state.newSessionDraft).toEqual(draft);
		// cwd 必须镜像 draft.cwd：否则页面/activeCwd 显示 A 项目、promotion 却按 B 项目建会话
		expect(state.cwd).toBe("/proj/draft");
		expect(state.newSessionDraft?.cwd).toBe("/proj/draft");
	});

	it("已有 cwd=null 的 draft 时关掉最后一个真实会话：store.cwd 严格镜像 draft.cwd（含 null）", async () => {
		// 开机（无 lastCwd）那份：cwd 为空，从未选过项目
		useSessionsStore.setState({ cwd: null });
		useSessionsStore.getState().activateNewSessionDraft();
		expect(useSessionsStore.getState().newSessionDraft?.cwd).toBeNull();

		// 用户打开一个真实会话（它的项目是 /proj/opened）再把它关掉
		useSessionsStore.setState({
			sessions: [realMeta("opened", "/proj/opened")],
			activeSessionId: "opened",
			cwd: "/proj/opened",
		});
		await useSessionsStore.getState().closeSession("opened");

		const state = useSessionsStore.getState();
		expect(state.activeSessionId).toBeNull();
		// 关键：draft 还没选项目 → store.cwd 也得是 null，不能回退成被关闭会话的项目
		expect(state.newSessionDraft?.cwd).toBeNull();
		expect(state.cwd).toBeNull();
	});

	it("转正途中点「＋」回新会话页 → 迟到的转正结果消费掉 draft 后必须立刻补一份", async () => {
		const created = deferred<SessionMeta>();
		piMock.createSession.mockImplementationOnce(() => created.promise);
		useSessionsStore.setState({ cwd: "/proj/a" });
		useSessionsStore.getState().activateNewSessionDraft();
		const promoting = useSessionsStore.getState().createSession();

		// 切真实会话再点「＋」：领新号 → 在途那次转正变成「迟到」
		useSessionsStore.setState({ sessions: [realMeta("b", "/proj/b")], activeSessionId: "b", cwd: "/proj/b" });
		useSessionsStore.getState().switchSession("b");
		useSessionsStore.getState().activateNewSessionDraft();
		expect(useSessionsStore.getState().activeSessionId).toBeNull();

		created.resolve(realMeta("new-1", "/proj/a"));
		expect(await promoting).toBe("new-1");

		const state = useSessionsStore.getState();
		expect(state.activeSessionId).toBeNull(); // 迟到：不抢焦点
		expect(state.sessions.map((s) => s.sessionId)).toContain("new-1");
		// 关键：不能留下「空白新会话页 + 没有 draft」的破态（否则 picker 写入静默丢失）
		expect(state.newSessionDraft).not.toBeNull();
		// 顶部新会话以点击时正在查看的 B 会话为模板。
		expect(state.newSessionDraft?.cwd).toBe("/proj/b");
	});
});

// ---------------------------------------------------------------------------
// 临时会话工作区接线（阶段 2）：成员只在「用户打开的入口」加入；
// 切会话与所有内部路径（GC 重建、冷启动恢复、只读检视）都不许擅自加入。
// ---------------------------------------------------------------------------
describe("工作区接线", () => {
	const memberIds = () => useSessionWorkspaceStore.getState().members.map((m) => m.sessionId);
	const activeFile = () => useSessionWorkspaceStore.getState().activeFile;

	it("promotion 成功：新会话记入工作区并成为当前成员（不种置顶）", async () => {
		piMock.createSession.mockResolvedValue(realMeta("new-1", "/p"));
		useSessionsStore.setState({ cwd: "/p" });
		useSessionsStore.getState().activateNewSessionDraft();

		expect(await useSessionsStore.getState().createSession()).toBe("new-1");

		expect(memberIds()).toEqual(["new-1"]);
		expect(activeFile()).toBe("/tmp/new-1.jsonl");
		// 置顶是另一套长期标记：工作区成员绝不能顺带进 pinnedSessions
		expect(useUiPreferencesStore.getState().pinnedSessions).toEqual([]);
	});

	it("promotion 失败：不记成员（失败的动作不产生工作区成员）", async () => {
		piMock.createSession.mockRejectedValue(new Error("boom"));
		useSessionsStore.setState({ cwd: "/p" });
		useSessionsStore.getState().activateNewSessionDraft();

		expect(await useSessionsStore.getState().createSession()).toBeNull();
		expect(memberIds()).toEqual([]);
	});

	it("迟到 promotion：仍记入工作区，但不抢 activeFile", async () => {
		const created = deferred<SessionMeta>();
		piMock.createSession.mockImplementationOnce(() => created.promise);
		useSessionsStore.setState({ sessions: [realMeta("other", "/p")], activeSessionId: "other", cwd: "/p" });
		useSessionsStore.getState().activateNewSessionDraft();
		const pending = useSessionsStore.getState().createSession();

		// 创建在途：用户切到别的会话（领新号，旧结果作废）
		useSessionsStore.getState().switchSession("other");
		created.resolve(realMeta("late-1", "/p"));
		expect(await pending).toBe("late-1");

		expect(memberIds()).toEqual(["late-1"]);
		expect(activeFile()).toBeNull(); // 用户当前看的 other 不是成员 → 空态（重启回新会话页）
	});

	it("fork 成功：分叉出的会话记入工作区", async () => {
		piMock.forkSession.mockResolvedValue(realMeta("fork-1", "/p"));
		useSessionsStore.setState({ sessions: [realMeta("r1", "/p")], activeSessionId: "r1" });

		expect(await useSessionsStore.getState().forkSession({ text: "hello" })).toBe("fork-1");
		expect(memberIds()).toEqual(["fork-1"]);
	});

	it("× 出去的会话：GC 在途重建也不会把它带回工作区", async () => {
		const closing = deferred<{ closed: boolean }>();
		piMock.closeSession.mockImplementationOnce(() => closing.promise);
		piMock.openSession.mockResolvedValue(realMeta("r2", "/p"));
		useSessionsStore.setState({ sessions: [realMeta("r2", "/p")], activeSessionId: "r2" });
		useSessionWorkspaceStore.getState().addMember({ file: "/tmp/r2.jsonl", sessionId: "r2" });

		const pending = useSessionsStore.getState().closeSession("r2", "gc");
		// 关闭在途：用户把 r2 从工作区 × 掉（还停在它上面 → 回新会话页）
		expect(useSessionWorkspaceStore.getState().removeMember("r2")).toEqual({
			removed: { file: "/tmp/r2.jsonl", sessionId: "r2" },
			wasActive: true,
			next: null,
		});
		closing.resolve({ closed: true });
		expect(await pending).toEqual({ closed: false }); // GC 竞态：后端会话被重建，UI 保留

		expect(useSessionsStore.getState().sessions.map((s) => s.sessionId)).toEqual(["r2"]);
		expect(memberIds()).toEqual([]);
		expect(activeFile()).toBeNull();
	});

	it("activeFile 跟随当前会话：切到非成员落 null，切回成员再指回来", async () => {
		piMock.openSession.mockResolvedValue(realMeta("sub-1", "/p"));
		useSessionWorkspaceStore.getState().addMember({ file: "/tmp/m1.jsonl", sessionId: "m1" });
		useSessionsStore.setState({ sessions: [realMeta("m1", "/p"), realMeta("sub-1", "/p")] });
		useSessionsStore.getState().switchSession("m1");
		expect(activeFile()).toBe("/tmp/m1.jsonl");

		// 只读子代理检视：不是工作区成员（也不该是）→ 当前没有工作区会话
		useSessionsStore.getState().switchSession("sub-1");
		expect(activeFile()).toBeNull();
		useSessionWorkspaceStore.getState().setActive(null);
		expect(memberIds()).toEqual(["m1"]); // 指针归零不影响成员

		useSessionsStore.getState().switchSession("m1");
		expect(activeFile()).toBe("/tmp/m1.jsonl");
	});

	it("openFromHistory（内部/只读入口）不加入工作区：成员只由用户入口决定", async () => {
		piMock.openSession.mockResolvedValue(realMeta("h1", "/p"));
		await useSessionsStore.getState().openFromHistory("/tmp/h1.jsonl");

		expect(useSessionsStore.getState().activeSessionId).toBe("h1");
		expect(memberIds()).toEqual([]);
		expect(activeFile()).toBeNull();
	});
});

it("cold start remote cwd keeps its environment and never requests local project trust", () => {
	const environment = { kind: "ssh", connectionId: "saved", environmentId: "data" } as const;
	const cwd = environmentEntityKey(environment, "/company/project");
	useSessionsStore.getState().activateNewSessionDraft();
	useSessionsStore.getState().activateNewSessionDraft(cwd);
	expect(useSessionsStore.getState().newSessionDraft?.environment).toEqual(environment);
	expect(useSessionsStore.getState().newSessionDraft?.cwd).toBe(cwd);
	expect(piMock.ensureProjectTrust).not.toHaveBeenCalled();
});
