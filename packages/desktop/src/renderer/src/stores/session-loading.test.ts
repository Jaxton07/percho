import { readFileSync } from "node:fs";
import type { PendingMessage } from "@percho/shared";
import {
	type AgentSessionEvent,
	emptyTranscript,
	environmentEntityKey,
	type LoadedSessionSummary,
	messagesToUIMessages,
	type PermissionMode,
	reduceEvent,
	type SessionBaseline,
	type SessionMeta,
} from "@percho/shared";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const pi = vi.hoisted(() => ({
	openSession: vi.fn(),
	verifySessionCatalog: vi.fn(),
	getSessionMessages: vi.fn(),
	getSessionBaseline: vi.fn(),
	setViewedSubagent: vi.fn(async () => {}),
	getLoadedSessions: vi.fn(async (): Promise<LoadedSessionSummary[]> => []),
	getFollowUpMessages: vi.fn(),
	getTodos: vi.fn(),
	getPermissionMode: vi.fn(),
	setPermissionMode: vi.fn(),
	markSessionHistoryReady: vi.fn(),
}));
vi.mock("../api", () => ({
	getPi: () =>
		Object.assign(pi, {
			forEnvironment: () => pi,
		}),
}));

import { setDailyDirForTest } from "../lib/daily";
import { acceptSessionEvent } from "./session-event-boundary";
import { clearSessionHistory, isHistoryReady } from "./session-history";
import { createSessionLoader } from "./session-loading";
import {
	currentNavigationToken,
	currentUserIntentToken,
	isLatestNavigation,
	isLatestUserIntent,
	noteUserIntent,
} from "./session-navigation";
import { useToastsStore } from "./toasts";
import { useTranscriptStore } from "./transcript";

/** 测试夹具：造一条待发送项（身份只要求在本用例内可区分）。 */
const pending = (text: string): PendingMessage => ({ id: text, kind: "queue", text, images: [] });

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (error: unknown) => void;
	const promise = new Promise<T>((done, fail) => {
		resolve = done;
		reject = fail;
	});
	return { promise, resolve, reject };
}
const ids = new Set<string>();
const meta = (id: string, name?: string): SessionMeta => {
	ids.add(id);
	return {
		sessionId: id,
		sessionFile: `/${id}.jsonl`,
		cwd: "/fixture",
		active: true,
		messageCount: 0,
		createdAt: 1,
		name,
	};
};
let fixtureSessions = new Map<string, SessionMeta>();
function fixture(id: string) {
	const sessions = new Map([[id, meta(id)]]),
		modes = new Map<string, PermissionMode>();
	fixtureSessions = sessions;
	const landMeta = vi.fn((value: SessionMeta) => {
		sessions.set(value.sessionId, value);
	});
	const writePermissionMode = vi.fn((key: string, mode: PermissionMode) => {
		modes.set(key, mode);
	});
	const loader = createSessionLoader({
		isOpen: (key) => sessions.has(key),
		isReadOnly: (key) => sessions.get(key)?.readOnly === true,
		landMeta,
		writePermissionMode,
	});
	return { loader, sessions, modes, landMeta, writePermissionMode };
}
beforeEach(() => {
	vi.resetAllMocks();
	pi.getSessionMessages.mockResolvedValue([]);
	// 兼容原有持久历史夹具；产品只调用getSessionBaseline，不再分别调用这些旧读取方法。
	pi.getSessionBaseline.mockImplementation(
		async ({ sessionId }: { sessionId: string }): Promise<SessionBaseline> => {
			const [history, todos, mode, loaded] = await Promise.all([
				pi.getSessionMessages({ sessionId }),
				pi.getTodos({ sessionId }),
				pi.getPermissionMode({ sessionId }),
				pi.getLoadedSessions(),
			]);
			const summary = loaded.find((item: LoadedSessionSummary) => item.meta.sessionId === sessionId);
			return {
				hydrationToken: `open:${sessionId}`,
				meta: fixtureSessions.get(sessionId) ?? meta(sessionId),
				sequence: 0,
				permissionMode: mode,
				transcript: {
					...emptyTranscript(),
					messages: messagesToUIMessages(history),
					pendingMessages: summary?.pendingMessages ?? [],
					todos,
					compactionPause: summary?.compactionPause ?? null,
				},
			};
		},
	);
	pi.getFollowUpMessages.mockResolvedValue([]);
	pi.getTodos.mockResolvedValue([]);
	pi.getPermissionMode.mockResolvedValue("default");
	pi.setPermissionMode.mockResolvedValue(undefined);
	pi.setViewedSubagent.mockResolvedValue(undefined);
	pi.markSessionHistoryReady.mockResolvedValue(undefined);
	useTranscriptStore.setState({ bySession: {} });
	useToastsStore.setState({ toasts: [] });
});
afterEach(() => {
	for (const id of ids) clearSessionHistory(id);
	ids.clear();
});

describe("remote open preflight", () => {
	const environment = { kind: "ssh" as const, connectionId: "loader", environmentId: "remote" };
	const file = environmentEntityKey(environment, "/old.jsonl");
	afterEach(() => setDailyDirForTest(null, environment));
	it("verifies unknown files without opening retired daily history", async () => {
		setDailyDirForTest(environmentEntityKey(environment, "/agent/daily"), environment);
		pi.verifySessionCatalog.mockResolvedValue([
			{
				status: "present",
				reference: { sessionFile: "/old.jsonl" },
				meta: { ...meta("old"), cwd: "/agent/daily/sub" },
			},
		]);
		const f = fixture("other");
		expect(await f.loader.ensureOpenSession(file)).toBeNull();
		expect(pi.verifySessionCatalog).toHaveBeenCalledOnce();
		expect(pi.openSession).not.toHaveBeenCalled();
	});
	it("shows an explicit remote open error without persisting its details to the console", async () => {
		const error = new Error("CHANNEL_WAKE_PAUSED: private remote path");
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		pi.verifySessionCatalog.mockResolvedValue([
			{
				status: "present",
				reference: { sessionFile: "/old.jsonl" },
				meta: { ...meta("normal"), cwd: "/project" },
			},
		]);
		pi.openSession.mockRejectedValue(error);
		try {
			expect(await fixture("other").loader.ensureOpenSession(file)).toBeNull();
			expect(useToastsStore.getState().toasts).toMatchObject([
				{ titleKey: "toast.channelWakeOpenFailed", detail: error.message },
			]);
			expect(log).not.toHaveBeenCalled();
		} finally {
			log.mockRestore();
		}
	});
	it("opens a verified ordinary remote project", async () => {
		setDailyDirForTest(environmentEntityKey(environment, "/agent/daily"), environment);
		pi.verifySessionCatalog.mockResolvedValue([
			{
				status: "present",
				reference: { sessionFile: "/old.jsonl" },
				meta: { ...meta("normal"), cwd: "/project" },
			},
		]);
		pi.openSession.mockResolvedValue({ ...meta("normal"), cwd: "/project" });
		const f = fixture("other");
		expect(await f.loader.ensureOpenSession(file, { loadBundle: false })).not.toBeNull();
		expect(pi.openSession).toHaveBeenCalledOnce();
	});
	it("does not open when read-only verification cannot determine cwd", async () => {
		pi.verifySessionCatalog.mockResolvedValue([
			{ status: "unknown", reference: { sessionFile: "/old.jsonl" } },
		]);
		const f = fixture("other");
		expect(await f.loader.ensureOpenSession(file)).toBeNull();
		expect(pi.openSession).not.toHaveBeenCalled();
	});
});

describe("session loader owns flights and data, not navigation", () => {
	it("installs the channel pause from the backend baseline", async () => {
		const f = fixture("channel-pause");
		const pause = { reason: "stopped" as const, timestamp: 123 };
		pi.getSessionBaseline.mockResolvedValueOnce({
			hydrationToken: "open:channel-pause",
			meta: meta("channel-pause"),
			sequence: 0,
			permissionMode: "default",
			transcript: emptyTranscript(),
			channelWakePause: pause,
		});
		await f.loader.loadSessionBundle("channel-pause");
		expect(useTranscriptStore.getState().bySession["channel-pause"]?.channelWakePause).toEqual(pause);
	});
	it("does not use server snapshot timestamps as client execution starts", async () => {
		const id = "snapshot-clock";
		const f = fixture(id);
		const event = (type: string, extra: Record<string, unknown> = {}) =>
			({ type, ...extra }) as AgentSessionEvent;
		let transcript = reduceEvent(emptyTranscript(), event("agent_start"));
		transcript = reduceEvent(
			transcript,
			event("message_update", {
				assistantMessageEvent: {
					type: "toolcall_start",
					contentIndex: 0,
					partial: { content: [{ type: "toolCall", name: "codemode" }] },
				},
			}),
		);
		transcript = reduceEvent(
			transcript,
			event("message_update", {
				assistantMessageEvent: {
					type: "toolcall_end",
					contentIndex: 0,
					toolCall: { id: "call", name: "codemode", arguments: {} },
				},
			}),
		);
		transcript = reduceEvent(
			transcript,
			event("tool_execution_start", { toolCallId: "call", toolName: "codemode", args: {} }),
		);
		expect(transcript.streaming?.tools[0]?.startedAt).toBeDefined();
		const baseline: SessionBaseline = {
			hydrationToken: `open:${id}`,
			meta: meta(id),
			sequence: 1,
			permissionMode: "default",
			transcript,
		};
		pi.getSessionBaseline.mockResolvedValueOnce(baseline);
		await f.loader.loadSessionBundle(id);
		const installed = useTranscriptStore.getState().bySession[id];
		expect(installed?.agentActive).toBe(true);
		expect(installed?.streaming?.tools[0]).toMatchObject({
			id: "call",
			state: "running",
			startedAt: undefined,
		});
		expect(baseline.transcript.streaming?.tools[0]?.startedAt).toBeDefined();
	});
	it("暂停后重新观察不复用旧基线请求，旧请求结束也不会覆盖新结果", async () => {
		const id = "reentered-child";
		const f = fixture(id);
		const child = { ...meta(id), readOnly: true };
		f.sessions.set(id, child);
		const old = deferred<SessionBaseline>();
		const baseline: SessionBaseline = {
			hydrationToken: `open:${id}`,
			meta: child,
			sequence: 20,
			transcript: emptyTranscript(),
			permissionMode: "default",
		};
		pi.getSessionBaseline.mockReturnValueOnce(old.promise).mockResolvedValueOnce(baseline);
		const first = f.loader.loadSessionBundle(id, { observeSubagent: true });
		await vi.waitFor(() => expect(pi.getSessionBaseline).toHaveBeenCalledOnce());
		f.loader.invalidateBundle(id);
		await f.loader.loadSessionBundle(id, { observeSubagent: true });
		old.resolve({ ...baseline, sequence: 2, transcript: { ...emptyTranscript(), agentActive: true } });
		await first;
		expect(pi.getSessionBaseline).toHaveBeenCalledTimes(2);
		expect(useTranscriptStore.getState().bySession[id]?.agentActive).toBe(false);
		expect(isHistoryReady(id)).toBe(true);
	});
	it("开启观察的回执迟到时，已经离开的页面不再请求或安装基线", async () => {
		const id = "left-child";
		const f = fixture(id);
		f.sessions.set(id, { ...meta(id), readOnly: true });
		const enabling = deferred<void>();
		pi.setViewedSubagent.mockReturnValueOnce(enabling.promise);
		const loading = f.loader.loadSessionBundle(id, { observeSubagent: true });
		f.loader.invalidateBundle(id);
		enabling.resolve();
		await loading;
		expect(pi.getSessionBaseline).not.toHaveBeenCalled();
		expect(isHistoryReady(id)).toBe(false);
	});
	it("恢复观察前先缓冲增量，基线落地后只接续较新的事件", async () => {
		const id = "resume-child";
		const f = fixture(id);
		const child = { ...meta(id), readOnly: true };
		f.sessions.set(id, child);
		const enabling = deferred<void>();
		pi.setViewedSubagent.mockReturnValueOnce(enabling.promise);
		pi.getSessionBaseline.mockResolvedValue({
			meta: child,
			sequence: 12,
			transcript: emptyTranscript(),
			permissionMode: "default",
		});
		const applyOld = vi.fn(),
			applyNew = vi.fn();
		const loading = f.loader.loadSessionBundle(id, { observeSubagent: true });
		expect(pi.setViewedSubagent).toHaveBeenCalledWith({ sessionId: id });
		expect(pi.getSessionBaseline).not.toHaveBeenCalled();
		acceptSessionEvent(id, 12, {}, applyOld);
		acceptSessionEvent(id, 13, {}, applyNew);
		expect(applyNew).not.toHaveBeenCalled();
		enabling.resolve();
		await loading;
		expect(applyOld).not.toHaveBeenCalled();
		expect(applyNew).toHaveBeenCalledOnce();
	});
	it("本机只读子代理使用进行中基线，确保打开后可见运行态", async () => {
		const id = "local-running-child";
		const f = fixture(id);
		const child = { ...meta(id), readOnly: true };
		f.sessions.set(id, child);
		pi.getSessionBaseline.mockResolvedValue({
			meta: child,
			sequence: 12,
			transcript: { ...emptyTranscript(), phase: "streaming", agentActive: true },
			permissionMode: "default",
		});
		await f.loader.loadSessionBundle(id);
		expect(pi.getSessionBaseline).toHaveBeenCalledWith({
			sessionId: id,
			imageMode: "references",
			historyTurns: 4,
		});
		expect(pi.getSessionMessages).not.toHaveBeenCalled();
		expect(useTranscriptStore.getState().bySession[id]?.phase).toBe("streaming");
		expect(useTranscriptStore.getState().bySession[id]?.agentActive).toBe(true);
		expect(isHistoryReady(id)).toBe(true);
	});
	it("reads an old snapshot pause and clears it when the new snapshot has no pause", async () => {
		const f = fixture("paused");
		pi.getLoadedSessions.mockResolvedValue([
			{
				meta: meta("paused"),
				sequence: 2,
				pendingMessages: [pending("pending")],
				permissionMode: "default",
				streaming: false,
				compacting: false,
				compactionPause: { reason: "failed", errorMessage: "offline" },
			},
		]);
		pi.getFollowUpMessages.mockResolvedValue(["pending"]);
		await f.loader.loadSessionBundle("paused");
		expect(useTranscriptStore.getState().bySession.paused).toMatchObject({
			compactionPause: { reason: "failed", errorMessage: "offline" },
			pendingMessages: [pending("pending")],
			agentActive: false,
		});
		useTranscriptStore.getState().loadHistory("paused", []);
		expect(useTranscriptStore.getState().bySession.paused?.compactionPause?.reason).toBe("failed");
		pi.getLoadedSessions.mockResolvedValue([]);
		pi.getFollowUpMessages.mockResolvedValue([]);
		await f.loader.loadSessionBundle("paused");
		expect(useTranscriptStore.getState().bySession.paused?.compactionPause).toBeNull();
		expect(useTranscriptStore.getState().bySession.paused?.pendingMessages).toEqual([]);
		expect(emptyTranscript().compactionPause).toBeNull();
	});
	it.each(["{}", '{"compactionPause":null}', '{"compactionPause":{}}'])(
		"reads %s from an old snapshot as unpaused",
		async (pauseFields) => {
			const id = "legacy-snapshot";
			const f = fixture(id);
			const { compactionPause: _pause, ...transcript } = emptyTranscript();
			pi.getSessionBaseline.mockResolvedValue({
				hydrationToken: `open:${id}`,
				meta: meta(id),
				sequence: 0,
				permissionMode: "default",
				transcript: { ...transcript, ...JSON.parse(pauseFields) },
			});
			await f.loader.loadSessionBundle(id);
			expect(useTranscriptStore.getState().bySession[id]?.compactionPause).toBeNull();
		},
	);
	it("摘要里的引导项在装载后重建气泡（切走再切回、重载同一路径）", async () => {
		const f = fixture("steer");
		pi.getLoadedSessions.mockResolvedValue([
			{
				meta: meta("steer"),
				sequence: 1,
				pendingMessages: [{ id: "s1", kind: "steer", text: "引导中", images: [] }],
				permissionMode: "default",
				streaming: true,
				compacting: false,
				compactionPause: null,
			},
		]);
		await f.loader.loadSessionBundle("steer");
		const entry = useTranscriptStore.getState().bySession.steer;
		const steering = entry?.messages.filter((message) => message.kind === "user" && message.steering);
		expect(steering).toHaveLength(1);
		expect(steering?.[0]).toMatchObject({ pending: true, steering: { itemId: "s1" } });
		// 同一份摘要再装一次不会叠加
		await f.loader.loadSessionBundle("steer");
		expect(
			useTranscriptStore
				.getState()
				.bySession.steer?.messages.filter((message) => message.kind === "user" && message.steering),
		).toHaveLength(1);
	});

	it("forget invalidates old file landing; old finally cannot remove a new flight", async () => {
		const f = fixture("file"),
			old = deferred<SessionMeta>(),
			next = deferred<SessionMeta>();
		pi.openSession.mockReturnValueOnce(old.promise).mockReturnValueOnce(next.promise);
		const first = f.loader.ensureOpenSession(" /file.jsonl ", { loadBundle: false });
		f.loader.forget("file", "/file.jsonl");
		f.sessions.delete("file");
		const second = f.loader.ensureOpenSession("/file.jsonl", { loadBundle: false });
		try {
			old.resolve(meta("file", "old"));
			expect(await first).toBeNull();
			expect(f.landMeta).not.toHaveBeenCalled();
			expect(f.loader.ensureOpenSession(" /file.jsonl ")).toBe(second);
			expect(pi.openSession).toHaveBeenCalledTimes(2);
			next.resolve(meta("file", "new"));
			expect((await second)?.name).toBe("new");
			expect(f.landMeta).toHaveBeenCalledOnce();
		} finally {
			old.resolve(meta("file"));
			next.resolve(meta("file"));
			await Promise.allSettled([first, second]);
		}
	});
	it("forgotten old open rejection stays silent and leaves the replacement flight/meta intact", async () => {
		const f = fixture("open-reject"),
			old = deferred<SessionMeta>(),
			next = deferred<SessionMeta>();
		pi.openSession.mockReturnValueOnce(old.promise).mockReturnValueOnce(next.promise);
		const first = f.loader.ensureOpenSession("/open-reject.jsonl");
		f.loader.forget("open-reject", "/open-reject.jsonl");
		f.sessions.delete("open-reject");
		const second = f.loader.ensureOpenSession("/open-reject.jsonl");
		try {
			old.reject(Error("obsolete open"));
			expect(await first).toBeNull();
			expect(useToastsStore.getState().toasts).toEqual([]);
			expect(f.landMeta).not.toHaveBeenCalled();
			expect(f.loader.ensureOpenSession("/open-reject.jsonl")).toBe(second);
			expect(pi.openSession).toHaveBeenCalledTimes(2);
			next.resolve(meta("open-reject", "new"));
			expect((await second)?.name).toBe("new");
			expect(f.sessions.get("open-reject")?.name).toBe("new");
		} finally {
			old.resolve(meta("open-reject"));
			next.resolve(meta("open-reject"));
			await Promise.allSettled([first, second]);
		}
	});
	it("forgotten old bundle rejection stays silent and leaves the replacement file flight intact", async () => {
		const f = fixture("bundle-reject"),
			oldHistory = deferred<never[]>(),
			next = deferred<SessionMeta>();
		pi.openSession.mockResolvedValueOnce(meta("bundle-reject", "old")).mockReturnValueOnce(next.promise);
		pi.getSessionMessages.mockReturnValueOnce(oldHistory.promise);
		const first = f.loader.ensureOpenSession("/bundle-reject.jsonl");
		let second: Promise<SessionMeta | null> | undefined;
		try {
			await vi.waitFor(() => expect(pi.getSessionMessages).toHaveBeenCalledOnce());
			f.loader.forget("bundle-reject", "/bundle-reject.jsonl");
			f.sessions.delete("bundle-reject");
			second = f.loader.ensureOpenSession("/bundle-reject.jsonl");
			oldHistory.reject(Error("obsolete bundle"));
			expect(await first).toBeNull();
			expect(useToastsStore.getState().toasts).toEqual([]);
			expect(f.sessions.has("bundle-reject")).toBe(false);
			expect(f.loader.ensureOpenSession("/bundle-reject.jsonl")).toBe(second);
			expect(pi.openSession).toHaveBeenCalledTimes(2);
			next.resolve(meta("bundle-reject", "new"));
			expect((await second)?.name).toBe("new");
			expect(f.sessions.get("bundle-reject")?.name).toBe("new");
		} finally {
			oldHistory.resolve([]);
			next.resolve(meta("bundle-reject"));
			await Promise.allSettled([first, ...(second ? [second] : [])]);
		}
	});
	it("valid bundle failure returns opened meta and exactly one toast", async () => {
		const f = fixture("valid-bundle-reject");
		pi.openSession.mockResolvedValue(meta("valid-bundle-reject"));
		pi.getTodos.mockRejectedValueOnce(Error("valid bundle"));
		expect(await f.loader.ensureOpenSession("/valid-bundle-reject.jsonl")).toMatchObject({
			sessionId: "valid-bundle-reject",
		});
		expect(useToastsStore.getState().toasts).toHaveLength(1);
	});
	it("loadBundle:false also checks identity after synchronous landMeta invalidation", async () => {
		const f = fixture("land-forget");
		pi.openSession.mockResolvedValue(meta("land-forget"));
		f.landMeta.mockImplementationOnce(() => {
			f.loader.forget("land-forget", "/land-forget.jsonl");
		});
		expect(await f.loader.ensureOpenSession("/land-forget.jsonl", { loadBundle: false })).toBeNull();
		expect(pi.getSessionMessages).not.toHaveBeenCalled();
		expect(useToastsStore.getState().toasts).toEqual([]);
	});
	it("forget/reopen keeps new bundle flight through old finally; epoch blocks old history/permission/ACK", async () => {
		const f = fixture("bundle"),
			old = deferred<never[]>(),
			next = deferred<never[]>();
		pi.getSessionMessages.mockReturnValueOnce(old.promise).mockReturnValueOnce(next.promise);
		const first = f.loader.loadSessionBundle("bundle");
		f.loader.forget("bundle", "/bundle.jsonl");
		f.sessions.set("bundle", meta("bundle", "new"));
		const second = f.loader.loadSessionBundle("bundle");
		try {
			old.resolve([]);
			await first;
			expect(isHistoryReady("bundle")).toBe(false);
			expect(pi.markSessionHistoryReady).not.toHaveBeenCalled();
			expect(f.writePermissionMode).not.toHaveBeenCalled();
			expect(f.loader.loadSessionBundle("bundle")).toBe(second);
			expect(pi.getSessionMessages).toHaveBeenCalledTimes(2);
			next.resolve([]);
			await second;
			expect(isHistoryReady("bundle")).toBe(true);
			expect(pi.markSessionHistoryReady).toHaveBeenCalledOnce();
		} finally {
			old.resolve([]);
			next.resolve([]);
			await Promise.allSettled([first, second]);
		}
	});
	it("failed file flight reports one toast, clears for retry and reads ports on landing", async () => {
		const f = fixture("retry");
		pi.openSession.mockRejectedValueOnce(Error("open failure")).mockResolvedValue(meta("retry"));
		const first = f.loader.ensureOpenSession("/retry.jsonl"),
			second = f.loader.ensureOpenSession(" /retry.jsonl ");
		expect(first).toBe(second);
		expect(await first).toBeNull();
		expect(useToastsStore.getState().toasts).toHaveLength(1);
		f.sessions.delete("retry");
		expect(await f.loader.ensureOpenSession("/retry.jsonl")).toMatchObject({ sessionId: "retry" });
		expect(f.sessions.has("retry")).toBe(true);
		expect(pi.openSession).toHaveBeenCalledTimes(2);
	});
	it("failed bundle clears its flight so a new bundle can retry while history retains its own ready protocol", async () => {
		const f = fixture("bundle-retry");
		pi.getTodos.mockRejectedValueOnce(Error("bundle failure")).mockResolvedValue([]);
		await expect(f.loader.loadSessionBundle("bundle-retry")).rejects.toThrow("bundle failure");
		await expect(f.loader.loadSessionBundle("bundle-retry")).resolves.toBeUndefined();
		expect(pi.getTodos).toHaveBeenCalledTimes(3);
		expect(isHistoryReady("bundle-retry")).toBe(true);
	});
	it("uses the backend permission baseline without restoring a UI preference", async () => {
		const f = fixture("permission");
		await f.loader.loadSessionBundle("permission");
		expect(f.modes.get("permission")).toBe("default");
		expect(pi.setPermissionMode).not.toHaveBeenCalled();
	});
	it("data-only load does not claim either token; noteUserIntent leaves activation valid", async () => {
		const activation = currentNavigationToken(),
			intent = currentUserIntentToken();
		const f = fixture("data");
		pi.openSession.mockResolvedValue(meta("data"));
		await f.loader.ensureOpenSession("/data.jsonl");
		expect(currentNavigationToken()).toBe(activation);
		expect(currentUserIntentToken()).toBe(intent);
		noteUserIntent();
		expect(isLatestNavigation(activation)).toBe(true);
		expect(isLatestUserIntent(intent)).toBe(false);
	});
	it("production imports and declared data ports enforce narrow dependency direction", () => {
		const source = ts.createSourceFile(
			"session-loading.ts",
			readFileSync(new URL("./session-loading.ts", import.meta.url), "utf8"),
			ts.ScriptTarget.Latest,
			true,
		);
		const imports = source.statements
			.filter(ts.isImportDeclaration)
			.map((item) => (item.moduleSpecifier as ts.StringLiteral).text);
		expect(imports).toEqual(
			expect.arrayContaining(["../environment-api", "./session-history", "./transcript", "./toasts"]),
		);
		expect(
			imports.filter((name) => /(?:sessions|projects|workspace|navigation|drafts)(?:$|\/)/.test(name)),
		).toEqual([]);
		const ports = source.statements.find(
			(item): item is ts.InterfaceDeclaration =>
				ts.isInterfaceDeclaration(item) && item.name.text === "SessionDataPorts",
		);
		expect(ports?.members.map((member) => member.name?.getText(source)).sort()).toEqual([
			"getCachedMeta",
			"isOpen",
			"isReadOnly",
			"landMeta",
			"writePermissionMode",
		]);
		const leaf = ts.createSourceFile(
			"session-navigation.ts",
			readFileSync(new URL("./session-navigation.ts", import.meta.url), "utf8"),
			ts.ScriptTarget.Latest,
			true,
		);
		expect(leaf.statements.filter(ts.isImportDeclaration)).toEqual([]);
	});
});
