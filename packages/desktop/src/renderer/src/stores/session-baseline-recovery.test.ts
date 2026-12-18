import type { PendingMessage } from "@percho/shared";
import {
	emptyTranscript,
	environmentEntityKey,
	type PermissionMode,
	type SessionBaseline,
	type SessionEvent,
	type SessionMeta,
} from "@percho/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
	openSession: vi.fn(),
	closeSession: vi.fn(),
	getSessionBaseline: vi.fn(),
	getSessionHistoryPage: vi.fn(),
	markSessionHistoryReady: vi.fn(),
	setViewedSubagent: vi.fn(),
	prompt: vi.fn(),
}));
const desktop = vi.hoisted(() => ({ saveUiState: vi.fn(), forEnvironment: vi.fn() }));
vi.mock("../api", () => ({ getPi: () => desktop }));

import { acceptSessionEvent } from "./session-event-boundary";
import { clearSessionHistory, isHistoryReady, retrySessionHistory } from "./session-history";
import { loadOlderHistory } from "./session-history-paging";
import { useSessionWorkspaceStore } from "./session-workspace";
import { reloadSessionHistory, useSessionsStore } from "./sessions";
import { useTranscriptStore } from "./transcript";

/** 测试夹具：造一条待发送项（身份只要求在本用例内可区分）。 */
const pending = (text: string): PendingMessage => ({ id: text, kind: "queue", text, images: [] });

const file = "/project/session.jsonl";
const meta: SessionMeta = {
	sessionId: "baseline-session",
	sessionFile: file,
	cwd: "/project",
	name: "旧名称",
	active: true,
	messageCount: 0,
	createdAt: 1,
};
function baseline(name: string, permissionMode: PermissionMode = "default"): SessionBaseline {
	return {
		hydrationToken: "opened-instance",
		meta: { ...meta, name, model: { provider: "fixture", modelId: "restored" } },
		sequence: 0,
		permissionMode,
		transcript: {
			...emptyTranscript(),
			messages: [{ kind: "user", id: "history", text: "已恢复历史", images: [], timestamp: 1 }],
		},
	};
}
function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (error: Error) => void;
	const promise = new Promise<T>((yes, no) => {
		resolve = yes;
		reject = no;
	});
	return { promise, resolve, reject };
}

beforeEach(() => {
	vi.resetAllMocks();
	desktop.forEnvironment.mockReturnValue(api);
	desktop.saveUiState.mockResolvedValue(undefined);
	api.openSession.mockResolvedValue(meta);
	api.closeSession.mockResolvedValue({ closed: true });
	api.markSessionHistoryReady.mockResolvedValue(undefined);
	api.setViewedSubagent.mockResolvedValue(undefined);
	useSessionsStore.setState({
		sessions: [],
		activeSessionId: null,
		newSessionDraft: null,
		cwd: null,
		permissionModes: {},
	});
	useTranscriptStore.setState({ bySession: {} });
	useSessionWorkspaceStore.setState({ members: [], activeFile: null, epoch: 0 });
});
afterEach(() => {
	for (const session of useSessionsStore.getState().sessions) clearSessionHistory(session.sessionId);
	clearSessionHistory(meta.sessionId);
	vi.restoreAllMocks();
});

describe("基线完整恢复", () => {
	it.each([
		{ full: false, mode: "fullAccess" as const },
		{ full: true, mode: "default" as const },
	])("显式重装 full=$full 采纳新元数据和后端权限 $mode", async ({ full, mode }) => {
		useSessionsStore.setState({
			sessions: [meta],
			permissionModes: mode === "default" ? { [meta.sessionId]: "fullAccess" } : {},
		});
		api.getSessionBaseline.mockResolvedValueOnce(baseline("重装的新名称", mode));

		await reloadSessionHistory(meta.sessionId, full);

		expect(useSessionsStore.getState().sessions).toEqual([baseline("重装的新名称", mode).meta]);
		expect(useSessionsStore.getState().permissionModes).toEqual(
			mode === "default" ? {} : { [meta.sessionId]: "fullAccess" },
		);
		expect(api.getSessionBaseline).toHaveBeenCalledWith({
			sessionId: meta.sessionId,
			imageMode: "references",
			historyTurns: full ? undefined : 4,
		});
	});

	it.each([
		{ retry: true, mode: "fullAccess" as const },
		{ retry: true, mode: "default" as const },
		{ retry: false, mode: "fullAccess" as const },
		{ retry: false, mode: "default" as const },
	])("首次读取 retry=$retry 在确认就绪前恢复真实元数据、权限 $mode 与历史", async ({ retry, mode }) => {
		const acknowledged = deferred<void>();
		const observations: unknown[] = [];
		useSessionsStore.setState({ permissionModes: { [meta.sessionId]: "fullAccess" } });
		if (retry) api.getSessionBaseline.mockRejectedValueOnce(new Error("first read failed"));
		api.getSessionBaseline.mockResolvedValueOnce(baseline("恢复的新名称", mode));
		api.markSessionHistoryReady.mockImplementation(async () => {
			const state = useSessionsStore.getState();
			observations.push({
				meta: state.sessions.find((session) => session.sessionId === meta.sessionId),
				mode: state.permissionModes[meta.sessionId],
				messages: useTranscriptStore.getState().bySession[meta.sessionId]?.messages,
				ready: isHistoryReady(meta.sessionId),
			});
			acknowledged.resolve();
		});

		await useSessionsStore.getState().openFromHistory(file);
		await acknowledged.promise;

		expect(observations).toEqual([
			{
				meta: baseline("恢复的新名称", mode).meta,
				mode: mode === "default" ? undefined : "fullAccess",
				messages: [{ kind: "user", id: "history", text: "已恢复历史", images: [], timestamp: 1 }],
				ready: true,
			},
		]);
	});
});

describe("引导气泡随基线重建", () => {
	it("基线里的引导项在安装后还原成“引导中”气泡，不重复也不丢", async () => {
		useSessionsStore.setState({ sessions: [meta] });
		const snapshot = baseline("带引导", "default");
		snapshot.transcript.pendingMessages = [{ id: "s1", kind: "steer", text: "引导中", images: [] }];
		api.getSessionBaseline.mockResolvedValueOnce(snapshot);
		await reloadSessionHistory(meta.sessionId);
		const entry = useTranscriptStore.getState().bySession[meta.sessionId];
		const steering = entry?.messages.filter((message) => message.kind === "user" && message.steering);
		expect(steering).toHaveLength(1);
		expect(steering?.[0]).toMatchObject({ pending: true, steering: { itemId: "s1" }, text: "引导中" });
		// 再装一次同一份基线不会叠加气泡
		api.getSessionBaseline.mockResolvedValueOnce(snapshot);
		await reloadSessionHistory(meta.sessionId);
		expect(
			useTranscriptStore
				.getState()
				.bySession[meta.sessionId]?.messages.filter((message) => message.kind === "user" && message.steering),
		).toHaveLength(1);
	});
});

describe("安装与事件接续", () => {
	it.each(["install", "replay"])("%s 失败不确认，随后从现有切换入口完整恢复", async (stage) => {
		useSessionsStore.setState({ sessions: [meta] });
		const snapshot = deferred<SessionBaseline>();
		api.getSessionBaseline.mockReturnValueOnce(snapshot.promise);
		let injected = false;
		const off = useTranscriptStore.subscribe((state, previous) => {
			const current = state.bySession[meta.sessionId];
			const old = previous.bySession[meta.sessionId];
			const fails =
				stage === "install"
					? Boolean(current?.messages.length && current.messages !== old?.messages)
					: Boolean(current?.agentActive && !old?.agentActive);
			if (!injected && fails) {
				injected = true;
				throw new Error(`${stage} failed`);
			}
		});
		try {
			const loading = reloadSessionHistory(meta.sessionId);
			if (stage === "replay") {
				const event: SessionEvent = { type: "agent_start" };
				acceptSessionEvent(meta.sessionId, 1, event, () =>
					useTranscriptStore.getState().applyEvent(meta.sessionId, event),
				);
			}
			snapshot.resolve(baseline("失败的安装", "fullAccess"));
			await loading;
		} finally {
			off();
		}
		expect(injected).toBe(true);
		expect(isHistoryReady(meta.sessionId)).toBe(false);
		expect(api.markSessionHistoryReady).not.toHaveBeenCalled();
		expect(useTranscriptStore.getState().bySession[meta.sessionId]?.historyLoadError).toBe(`${stage} failed`);

		const acknowledged = deferred<void>();
		api.getSessionBaseline.mockResolvedValueOnce(baseline("重试成功", "fullAccess"));
		api.markSessionHistoryReady.mockImplementation(async () => acknowledged.resolve());
		useSessionsStore.getState().switchSession(meta.sessionId);
		await acknowledged.promise;
		expect(useSessionsStore.getState().sessions).toEqual([baseline("重试成功").meta]);
		expect(useSessionsStore.getState().permissionModes).toEqual({ [meta.sessionId]: "fullAccess" });
		expect(useTranscriptStore.getState().bySession[meta.sessionId]?.historyLoadError).toBeUndefined();
		expect(isHistoryReady(meta.sessionId)).toBe(true);
	});

	it("读取期间的事件在确认前接续，重复序号不重复输出且保留待回答交互", async () => {
		useSessionsStore.setState({ sessions: [meta] });
		const permission = {
			id: "permission",
			sessionId: meta.sessionId,
			title: "权限",
			message: "请确认",
			kind: "other" as const,
		};
		useTranscriptStore.getState().addPermission(meta.sessionId, permission);
		const snapshot = deferred<SessionBaseline>();
		api.getSessionBaseline.mockReturnValueOnce(snapshot.promise);
		const observations: unknown[] = [];
		api.markSessionHistoryReady.mockImplementation(async () => {
			const transcript = useTranscriptStore.getState().bySession[meta.sessionId];
			observations.push({
				mode: useSessionsStore.getState().permissionModes[meta.sessionId],
				name: useSessionsStore.getState().sessions[0]?.name,
				text: transcript?.streaming?.text,
				permissions: transcript?.pendingPermissions,
				ready: isHistoryReady(meta.sessionId),
			});
		});
		const loading = reloadSessionHistory(meta.sessionId);
		const start: SessionEvent = { type: "agent_start" };
		const delta = {
			type: "message_update",
			assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "增量" },
		} as SessionEvent;
		for (const [sequence, event] of [
			[1, start],
			[2, delta],
			[2, delta],
		] as const)
			acceptSessionEvent(meta.sessionId, sequence, event, () =>
				useTranscriptStore.getState().applyEvent(meta.sessionId, event),
			);
		snapshot.resolve(baseline("事件前的基线", "fullAccess"));
		await loading;
		expect(observations).toEqual([
			{ mode: "fullAccess", name: "事件前的基线", text: "增量", permissions: [permission], ready: true },
		]);
	});

	it("旧历史翻页只前插，不改元数据、权限、活动态或交互", async () => {
		useSessionsStore.setState({ sessions: [meta] });
		const snapshot = baseline("首屏", "fullAccess");
		snapshot.transcript.history = {
			generation: "history-generation",
			sourceVersion: "source",
			hydrationToken: "opened-instance",
			hasOlder: true,
			cursor: "older",
			pageEntries: 1,
			pageTurns: 1,
		};
		snapshot.transcript.agentActive = true;
		snapshot.transcript.pendingMessages = [pending("queued")];
		api.getSessionBaseline.mockResolvedValueOnce(snapshot);
		await reloadSessionHistory(meta.sessionId);
		const permission = {
			id: "permission",
			sessionId: meta.sessionId,
			title: "权限",
			message: "请确认",
			kind: "other" as const,
		};
		useTranscriptStore.getState().addPermission(meta.sessionId, permission);
		const before = useTranscriptStore.getState().bySession[meta.sessionId];
		api.getSessionHistoryPage.mockResolvedValueOnce({
			messages: [{ kind: "user", id: "older", text: "更早历史", images: [], timestamp: 0 }],
			history: { ...snapshot.transcript.history, hasOlder: false, cursor: undefined },
		});
		await loadOlderHistory(meta.sessionId);

		const after = useTranscriptStore.getState().bySession[meta.sessionId];
		expect(after?.messages.map((message) => message.id)).toEqual(["older", "history"]);
		expect(after).toMatchObject({
			agentActive: true,
			pendingPermissions: [permission],
			pendingMessages: [pending("queued")],
		});
		expect(after?.streaming).toBe(before?.streaming);
		expect(useSessionsStore.getState().sessions).toEqual([snapshot.meta]);
		expect(useSessionsStore.getState().permissionModes).toEqual({ [meta.sessionId]: "fullAccess" });
		expect(api.markSessionHistoryReady).toHaveBeenCalledTimes(1);
	});

	it("只读子代理恢复后仍只读，不触发新执行", async () => {
		const child = { ...meta, readOnly: true };
		api.openSession.mockResolvedValue(child);
		api.getSessionBaseline.mockResolvedValue({ ...baseline("子代理检视"), meta: child });
		await useSessionsStore.getState().openFromHistory(file);
		await vi.waitFor(() => expect(isHistoryReady(meta.sessionId)).toBe(true));
		expect(useSessionsStore.getState().sessions[0]?.readOnly).toBe(true);
		expect(api.setViewedSubagent).toHaveBeenCalledWith({ sessionId: meta.sessionId });
		expect(api.prompt).not.toHaveBeenCalled();
	});

	it.each([false, true])("同实例握手只确认一次，ACK 传输失败=%s 不回滚或自动重投", async (fails) => {
		useSessionsStore.setState({ sessions: [meta] });
		api.getSessionBaseline.mockResolvedValue(baseline("已安装", "fullAccess"));
		if (fails) api.markSessionHistoryReady.mockRejectedValueOnce(new Error("ACK transport failed"));
		await reloadSessionHistory(meta.sessionId);
		await reloadSessionHistory(meta.sessionId, true);
		expect(isHistoryReady(meta.sessionId)).toBe(true);
		expect(useSessionsStore.getState().sessions).toEqual([baseline("已安装").meta]);
		expect(useSessionsStore.getState().permissionModes).toEqual({ [meta.sessionId]: "fullAccess" });
		expect(api.markSessionHistoryReady).toHaveBeenCalledExactlyOnceWith({
			sessionId: meta.sessionId,
			hydrationToken: "opened-instance",
		});
	});
});

describe("基线实例与并发边界", () => {
	it("较新补拉完整落地后，首次装载的迟到成功不能覆盖", async () => {
		const old = deferred<SessionBaseline>();
		const started = deferred<void>();
		api.getSessionBaseline
			.mockImplementationOnce(() => {
				started.resolve();
				return old.promise;
			})
			.mockResolvedValueOnce(baseline("胜出的补拉", "fullAccess"));
		const opening = useSessionsStore.getState().openFromHistory(file);
		await started.promise;
		await reloadSessionHistory(meta.sessionId);
		old.resolve(baseline("过期的首次读取"));
		await opening;

		expect(useSessionsStore.getState().sessions).toEqual([baseline("胜出的补拉").meta]);
		expect(useSessionsStore.getState().permissionModes).toEqual({ [meta.sessionId]: "fullAccess" });
		expect(api.markSessionHistoryReady).toHaveBeenCalledExactlyOnceWith({
			sessionId: meta.sessionId,
			hydrationToken: "opened-instance",
		});
	});

	it.each(["关闭", "内存卸载"])("%s后同 ID 重开只采纳新打开实例", async (action) => {
		const old = deferred<SessionBaseline>();
		const started = deferred<void>();
		useSessionWorkspaceStore.getState().addMember({ file, sessionId: meta.sessionId });
		api.getSessionBaseline
			.mockImplementationOnce(() => {
				started.resolve();
				return old.promise;
			})
			.mockResolvedValueOnce({ ...baseline("新实例", "fullAccess"), hydrationToken: "new-instance" });
		const opening = useSessionsStore.getState().openFromHistory(file);
		await started.promise;
		if (action === "关闭") await useSessionsStore.getState().closeSession(meta.sessionId);
		else await useSessionsStore.getState().unloadSession(meta.sessionId);
		await useSessionsStore.getState().openFromHistory(file);
		old.resolve(baseline("旧实例"));
		await opening;

		expect(useSessionsStore.getState().sessions).toEqual([baseline("新实例").meta]);
		expect(useSessionsStore.getState().permissionModes).toEqual({ [meta.sessionId]: "fullAccess" });
		expect(api.markSessionHistoryReady).toHaveBeenCalledExactlyOnceWith({
			sessionId: meta.sessionId,
			hydrationToken: "new-instance",
		});
		expect(useSessionWorkspaceStore.getState().members.map((member) => member.file)).toEqual([file]);
	});

	it("切换会话和移除成员后，后台恢复只更新原会话数据", async () => {
		const other = { ...meta, sessionId: "other", sessionFile: "/project/other.jsonl" };
		useSessionsStore.setState({ sessions: [other], activeSessionId: other.sessionId });
		useTranscriptStore.getState().loadHistory(other.sessionId, []);
		useSessionWorkspaceStore.getState().addMember({ file, sessionId: meta.sessionId });
		useSessionWorkspaceStore.getState().addMember({ file: other.sessionFile, sessionId: other.sessionId });
		const snapshot = deferred<SessionBaseline>();
		const started = deferred<void>();
		api.getSessionBaseline.mockImplementationOnce(() => {
			started.resolve();
			return snapshot.promise;
		});
		const opening = useSessionsStore.getState().openFromHistory(file);
		await started.promise;
		useSessionsStore.getState().switchSession(other.sessionId);
		useSessionWorkspaceStore.getState().removeMember(file);
		snapshot.resolve(baseline("后台恢复", "fullAccess"));
		await opening;

		expect(useSessionsStore.getState().activeSessionId).toBe(other.sessionId);
		expect(
			useSessionsStore.getState().sessions.find((session) => session.sessionId === meta.sessionId)?.name,
		).toBe("后台恢复");
		expect(useSessionWorkspaceStore.getState().members.map((member) => member.file)).toEqual([
			other.sessionFile,
		]);
	});

	it.each(["成功", "失败"])("旧补拉先%s时失去重试资格，不能抢占较新的远端装载", async (completion) => {
		const environment = { kind: "ssh" as const, connectionId: "recovery", environmentId: "remote" };
		const id = environmentEntityKey(environment, meta.sessionId);
		const remoteMeta = {
			...meta,
			sessionId: id,
			sessionFile: environmentEntityKey(environment, file),
			cwd: environmentEntityKey(environment, meta.cwd),
		};
		useSessionsStore.setState({ sessions: [meta, remoteMeta] });
		const old = deferred<SessionBaseline>();
		const fresh = deferred<SessionBaseline>();
		const acknowledged = deferred<void>();
		api.markSessionHistoryReady.mockImplementation(async () => acknowledged.resolve());
		api.getSessionBaseline
			.mockReturnValueOnce(old.promise)
			.mockReturnValueOnce(fresh.promise)
			.mockResolvedValue(baseline("不应重启的旧补拉"));
		const reloading = reloadSessionHistory(id);
		useSessionsStore.getState().switchSession(id);
		if (completion === "成功") old.resolve(baseline("过期的补拉"));
		else old.reject(new Error("obsolete retry failed"));
		await reloading;
		// agent_settled 和本机切换都可触发这个现有重试入口。
		await retrySessionHistory(id);
		fresh.resolve(baseline("较新的远端装载", "fullAccess"));
		await acknowledged.promise;

		expect(useSessionsStore.getState().sessions.find((session) => session.sessionId === id)).toEqual({
			...baseline("较新的远端装载").meta,
			sessionId: id,
			sessionFile: remoteMeta.sessionFile,
			cwd: remoteMeta.cwd,
		});
		expect(
			useSessionsStore.getState().sessions.find((session) => session.sessionId === meta.sessionId),
		).toEqual(meta);
		expect(useSessionsStore.getState().permissionModes).toEqual({ [id]: "fullAccess" });
		expect(api.getSessionBaseline).toHaveBeenCalledTimes(2);
	});

	it("旧装载迟到失败不能抢占正在读取的新重装", async () => {
		const old = deferred<SessionBaseline>();
		const fresh = deferred<SessionBaseline>();
		const started = deferred<void>();
		api.getSessionBaseline
			.mockImplementationOnce(() => {
				started.resolve();
				return old.promise;
			})
			.mockReturnValueOnce(fresh.promise)
			.mockResolvedValue(baseline("不应启动的旧失败补拉"));
		const opening = useSessionsStore.getState().openFromHistory(file);
		await started.promise;
		const reloading = reloadSessionHistory(meta.sessionId, true);
		old.reject(new Error("obsolete read failed"));
		await opening;
		fresh.resolve(baseline("较新的完整重装", "fullAccess"));
		await reloading;

		expect(useSessionsStore.getState().sessions).toEqual([baseline("较新的完整重装").meta]);
		expect(useSessionsStore.getState().permissionModes).toEqual({ [meta.sessionId]: "fullAccess" });
		expect(api.getSessionBaseline).toHaveBeenCalledTimes(2);
		expect(isHistoryReady(meta.sessionId)).toBe(true);
	});
});
