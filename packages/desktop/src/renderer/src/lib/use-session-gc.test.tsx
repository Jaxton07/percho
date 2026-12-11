// @vitest-environment happy-dom
import {
	type EnvironmentRef,
	environmentEntityKey,
	type LoadedSessionSummary,
	REMOTE_OUTCOME_UNKNOWN,
	REMOTE_ROUTE_OFFLINE,
	type RemoteConnectionStatus,
	type RendererRemoteDiagnosticReport,
	type SessionMeta,
} from "@percho/shared";
import { act, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useI18nStore } from "../i18n";
import { initRemoteConnectionBridge, useRemoteConnectionStore } from "../stores/remote-connection";
import { useSessionsStore } from "../stores/sessions";
import { useToastsStore } from "../stores/toasts";
import { useTranscriptStore } from "../stores/transcript";
import { useSessionGc } from "./use-session-gc";

const remote = { kind: "ssh", connectionId: "company", environmentId: "fixture" } as const;
const key = (id: string) => environmentEntityKey(remote, id);
const session = (sessionId: string): SessionMeta => ({
	sessionId,
	cwd: "/project",
	active: true,
	messageCount: 3,
	createdAt: 0,
});
const remoteSummaries: LoadedSessionSummary[] = ["first", "second", "running"].map((id) => ({
	meta: session(id),
	sequence: 1,
	pendingMessages: [],
	permissionMode: "default",
	streaming: id === "running",
	compacting: false,
}));
const closeLocal = vi.fn(async (_input: { sessionId: string; intent?: string }) => ({ closed: true }));
const closeRemote = vi.fn(async (_input: { sessionId: string; intent?: string }) => ({ closed: true }));
const getLoadedSessions = vi.fn<() => Promise<LoadedSessionSummary[]>>();
const reportDiagnostic = vi.fn(async (_report: RendererRemoteDiagnosticReport) => {});
let onStatus: ((status: RemoteConnectionStatus) => void) | undefined;
let revision = 0;
const connection = (state: RemoteConnectionStatus["state"], generation = revision + 1) =>
	onStatus?.({
		state,
		revision: ++revision,
		epoch: "test-main",
		generation,
		connectionId: remote.connectionId,
		environment: remote,
	});

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (error: Error) => void;
	const promise = new Promise<T>((yes, no) => {
		resolve = yes;
		reject = no;
	});
	return { promise, resolve, reject };
}

function WorkbenchEffects() {
	useSessionGc();
	useEffect(() => initRemoteConnectionBridge(), []);
	return null;
}
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(1_000_000);
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	closeLocal.mockClear();
	closeRemote.mockReset();
	getLoadedSessions.mockReset();
	reportDiagnostic.mockClear();
	useTranscriptStore.setState({ bySession: {} });
	useToastsStore.setState({ toasts: [] });
	useSessionsStore.setState({
		activeSessionId: null,
		sessions: [session("local"), ...remoteSummaries.map(({ meta }) => session(key(meta.sessionId)))],
		lastUsedAt: {},
	});
	vi.stubGlobal("pi", {
		remoteGetCatalog: async () => ({ epoch: "", revision: 1, records: [], lastSuccessfulConnectionId: null }),
		remoteGetStatus: async () => ({
			state: "disconnected",
			epoch: "test-main",
			revision: ++revision,
			connectionId: remote.connectionId,
			environment: remote,
		}),
		remoteReportDiagnostic: reportDiagnostic,
		onRemoteCatalog: () => () => {},
		onRemoteConnectionStatus: (listener: typeof onStatus) => {
			onStatus = listener;
			return () => {
				onStatus = undefined;
			};
		},
		forEnvironment: (env: EnvironmentRef) => ({
			closeSession: env.kind === "local" ? closeLocal : closeRemote,
			getLoadedSessions,
			getPendingInteractions: async () => ({ revision: 1, permissions: [], dialogs: [], trust: [] }),
			setViewedSubagent: async () => {},
			listModels: async () => [],
			getDailyDir: async () => "/daily",
			listSessionProjects: async () => [],
		}),
	});
	root = createRoot(document.createElement("div"));
});
afterEach(async () => {
	connection("disconnected");
	await act(async () => root.unmount());
	vi.useRealTimers();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

const tick = (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms));
const mount = () => act(async () => root.render(<WorkbenchEffects />));
const openIds = () => useSessionsStore.getState().sessions.map(({ sessionId }) => sessionId);

it("leaves cached remote sessions alone while offline or recovering, without stopping local unload", async () => {
	const recovery = deferred<LoadedSessionSummary[]>();
	getLoadedSessions.mockReturnValue(recovery.promise);

	await mount();
	await tick(40_000);
	useSessionsStore.getState().updateSessionName(key("first"), "Cached");
	await tick(20_000);
	expect(closeLocal).toHaveBeenCalledExactlyOnceWith({ sessionId: "local", intent: "gc" });
	expect(closeRemote).not.toHaveBeenCalled();
	expect(useToastsStore.getState().toasts).toEqual([]);
	expect(openIds()).toEqual([key("first"), key("second"), key("running")]);

	connection("connected");
	await tick(40_000);
	expect(closeRemote).not.toHaveBeenCalled();
	expect(useToastsStore.getState().toasts).toEqual([]);

	recovery.resolve(remoteSummaries);
	await tick(20_000);
	expect(closeRemote.mock.calls.map(([input]) => input)).toEqual([
		{ sessionId: "first", intent: "gc", boundary: { epoch: "test-main", generation: revision } },
		{ sessionId: "second", intent: "gc", boundary: { epoch: "test-main", generation: revision } },
	]);
	expect(openIds()).toEqual([key("running")]);
});

it("does not dispatch the next candidate after a disconnect in the same round; manual failure still notifies", async () => {
	const first = deferred<{ closed: boolean }>();
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	vi.spyOn(console, "error").mockImplementation(() => {});
	getLoadedSessions.mockResolvedValue(remoteSummaries);
	closeRemote.mockReturnValueOnce(first.promise);

	await mount();
	connection("connected");
	await tick(20_000);
	expect(closeRemote).toHaveBeenCalledExactlyOnceWith({
		sessionId: "first",
		intent: "gc",
		boundary: { epoch: "test-main", generation: revision },
	});
	connection("disconnected");
	first.reject(new Error(`Error invoking remote method 'session:close': Error: ${REMOTE_ROUTE_OFFLINE}`));
	await tick(0);
	expect(closeRemote).toHaveBeenCalledTimes(1);
	expect(openIds()).toEqual([key("first"), key("second"), key("running")]);
	expect(useToastsStore.getState().toasts).toEqual([]);
	expect(warn).not.toHaveBeenCalled();

	await expect(useSessionsStore.getState().closeSession(key("second"))).resolves.toEqual({ closed: false });
	expect(useToastsStore.getState().toasts).toEqual([
		expect.objectContaining({ titleKey: "toast.closeFailed" }),
	]);
});

it("explains an active close in English while offline and Chinese while synchronizing", async () => {
	const previousLanguage = useI18nStore.getState().language;
	try {
		const recovery = deferred<LoadedSessionSummary[]>();
		getLoadedSessions.mockReturnValue(recovery.promise);
		await mount();
		connection("connected");
		connection("disconnected");
		useI18nStore.setState({ language: "en" });
		await useSessionsStore.getState().closeSession(key("first"));
		expect(useToastsStore.getState().toasts.at(-1)?.detail).toBe(
			"This SSH environment is not connected. Reconnect to it and try again.",
		);
		connection("connected");
		useI18nStore.setState({ language: "zh" });
		await useSessionsStore.getState().closeSession(key("first"));
		expect(useToastsStore.getState().toasts.at(-1)?.detail).toBe(
			"SSH 已连接。请等会话同步完成后再进行修改。",
		);
		expect(closeRemote).not.toHaveBeenCalled();
	} finally {
		useI18nStore.setState({ language: previousLanguage });
	}
});

it("explains a failed baseline and its pending retry rather than saying it is still syncing", async () => {
	const previousLanguage = useI18nStore.getState().language;
	try {
		getLoadedSessions.mockRejectedValueOnce(new Error("private baseline error"));
		getLoadedSessions.mockReturnValue(deferred<LoadedSessionSummary[]>().promise);
		await mount();
		connection("connected");
		await tick(0);
		useI18nStore.setState({ language: "en" });
		await useSessionsStore.getState().closeSession(key("first"));
		expect(useToastsStore.getState().toasts.at(-1)?.detail).toBe(
			"SSH is connected. Percho will retry synchronization automatically.",
		);
		await tick(1000);
		useI18nStore.setState({ language: "zh" });
		await useSessionsStore.getState().closeSession(key("first"));
		expect(useToastsStore.getState().toasts.at(-1)?.detail).toBe("SSH 已连接。Percho 会自动重试同步。");
		expect(closeRemote).not.toHaveBeenCalled();
	} finally {
		useI18nStore.setState({ language: previousLanguage });
	}
});

it("publishes failure and retry for only the current recovery, without a background toast", async () => {
	const stale = deferred<LoadedSessionSummary[]>();
	const current = deferred<LoadedSessionSummary[]>();
	const retry = deferred<LoadedSessionSummary[]>();
	getLoadedSessions
		.mockReturnValueOnce(stale.promise)
		.mockReturnValueOnce(current.promise)
		.mockReturnValueOnce(retry.promise);

	await mount();
	connection("connected", 1);
	connection("connected", 2);
	stale.resolve(remoteSummaries.slice(0, 1));
	await tick(20_000);
	const recovery = () => useRemoteConnectionStore.getState().sessionRecovery;
	expect(recovery()).toEqual({ environment: remote, state: "recovering" });
	expect(closeRemote).not.toHaveBeenCalled();
	expect(openIds()).toEqual([key("first"), key("second"), key("running")]);

	current.reject(new Error("summary unavailable"));
	await tick(0);
	expect(recovery()).toEqual({
		environment: remote,
		state: "failed",
		error: "summary unavailable",
	});
	expect(useToastsStore.getState().toasts).toEqual([]);
	await tick(1000);
	expect(recovery()).toEqual({ environment: remote, state: "recovering", error: "summary unavailable" });

	retry.resolve(remoteSummaries);
	await tick(19_000);
	expect(reportDiagnostic.mock.calls).toEqual([
		[{ kind: "sync-failed", connectionId: "company" }],
		[{ kind: "sync-recovered", connectionId: "company" }],
	]);
	expect(recovery()).toEqual({ environment: remote, state: "ready" });
	expect(openIds()).toEqual([key("running")]);
});

it("does not resend an uncertain unload on later ticks or reconnect until an existing receipt confirms the result", async () => {
	const op = { instanceId: "fixture-instance-with-a-long-id", epoch: 1, sequence: 2 };
	const id = `${op.instanceId}:${op.epoch}:${op.sequence}`;
	const replyLost = new Error(
		`Error invoking remote method 'session:close': Error: ${REMOTE_OUTCOME_UNKNOWN} Remote operation outcome may be unknown; check server state before retrying (${id})`,
	);
	getLoadedSessions.mockResolvedValue(remoteSummaries);
	closeRemote.mockRejectedValueOnce(replyLost);

	await mount();
	connection("connected", 1);
	await tick(60_000);
	expect(closeRemote.mock.calls.map(([input]) => input.sessionId)).toEqual(["first", "second"]);
	expect(openIds()).toContain(key("first"));
	expect(reportDiagnostic).toHaveBeenCalledExactlyOnceWith({
		kind: "unload-outcome-unknown",
		connectionId: "company",
	});
	expect(useToastsStore.getState().toasts).toEqual([]);

	connection("disconnected", 2);
	connection("connected", 3);
	await tick(40_000);
	expect(closeRemote.mock.calls.filter(([input]) => input.sessionId === "first")).toHaveLength(1);

	onStatus?.({
		...useRemoteConnectionStore.getState().status,
		revision: ++revision,
		operations: [
			{
				id,
				environment: remote,
				operation: op,
				createdAt: 0,
				receipt: { state: "rejected", error: "not run" },
			},
		],
	});
	// Dismissing the verified receipt before the next policy run must not strand the session.
	onStatus?.({ ...useRemoteConnectionStore.getState().status, revision: ++revision, operations: [] });
	await tick(20_000);
	expect(closeRemote.mock.calls.filter(([input]) => input.sessionId === "first")).toHaveLength(2);
	expect(openIds()).toEqual([key("running")]);
});

it("rate-limits real background failures by environment but still reports a manual rejection", async () => {
	vi.spyOn(console, "error").mockImplementation(() => {});
	getLoadedSessions.mockResolvedValue(remoteSummaries);
	closeRemote.mockRejectedValue(new Error("session close rejected"));
	const notifications: string[] = [];
	const stop = useToastsStore.subscribe(({ toasts }, previous) => {
		for (const toast of toasts) {
			if (toast.titleKey && !previous.toasts.includes(toast)) notifications.push(toast.titleKey);
		}
	});
	try {
		await mount();
		connection("connected");
		await tick(60_000);
		expect(closeRemote).toHaveBeenCalledTimes(6);
		expect(reportDiagnostic).toHaveBeenCalledExactlyOnceWith({
			kind: "unload-request-failed",
			connectionId: "company",
		});
		expect(openIds()).toEqual([key("first"), key("second"), key("running")]);
		expect(notifications).toEqual([]);
		await expect(useSessionsStore.getState().closeSession(key("first"))).resolves.toEqual({ closed: false });
		expect(closeRemote).toHaveBeenLastCalledWith({ sessionId: "first" });
		expect(notifications).toEqual(["toast.closeFailed"]);
	} finally {
		stop();
	}
});
