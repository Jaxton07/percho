// @vitest-environment happy-dom
import {
	type AvailableModel,
	type EnvironmentRef,
	emptyTranscript,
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
import { useSessionStatus } from "../components/session/session-status";
import { useI18nStore } from "../i18n";
import { initRemoteConnectionBridge, useRemoteConnectionStore } from "../stores/remote-connection";
import { installSessionBaseline } from "../stores/session-baseline-install";
import { beginSessionBaseline } from "../stores/session-event-boundary";
import { reloadSessionHistory, useSessionsStore } from "../stores/sessions";
import { useToastsStore } from "../stores/toasts";
import { useTranscriptStore } from "../stores/transcript";
import { useSessionGc } from "./use-session-gc";

const remote = { kind: "ssh", connectionId: "company", environmentId: "fixture" } as const;
const peer = { ...remote, connectionId: "peer" } as const;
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
const closePeer = vi.fn(async (_input: { sessionId: string; intent?: string }) => ({ closed: true }));
const getLoadedSessions = vi.fn<() => Promise<LoadedSessionSummary[]>>();
const getPeerSessions = vi.fn<() => Promise<LoadedSessionSummary[]>>();
const listModels = vi.fn(async (): Promise<AvailableModel[]> => []);
const verifySessionCatalog = vi.fn();
const openSession = vi.fn();
const getSessionBaseline = vi.fn();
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
	closePeer.mockReset();
	getLoadedSessions.mockReset();
	getPeerSessions.mockReset();
	listModels.mockReset();
	verifySessionCatalog.mockReset();
	openSession.mockReset();
	getSessionBaseline.mockReset();
	reportDiagnostic.mockClear();
	useTranscriptStore.setState({ bySession: {}, unloadedCompletions: new Set() });
	useToastsStore.setState({ toasts: [] });
	useSessionsStore.setState({
		activeSessionId: null,
		sessions: [session("local"), ...remoteSummaries.map(({ meta }) => session(key(meta.sessionId)))],
		lastUsedAt: {},
	});
	vi.stubGlobal("pi", {
		saveUiState: async () => {},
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
			closeSession:
				env.kind === "local" ? closeLocal : env.connectionId === peer.connectionId ? closePeer : closeRemote,
			getLoadedSessions:
				env.kind === "ssh" && env.connectionId === peer.connectionId ? getPeerSessions : getLoadedSessions,
			getPendingInteractions: async () => ({ revision: 1, permissions: [], dialogs: [], trust: [] }),
			setViewedSubagent: async () => {},
			listModels,
			verifySessionCatalog,
			openSession,
			getSessionBaseline,
			markSessionHistoryReady: async () => {},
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

function CompletionStatus() {
	return <output>{useSessionStatus("local")}</output>;
}

it("unloads an unread session but keeps its completion until viewed", async () => {
	const store = useTranscriptStore.getState();
	store.applyEvent("local", { type: "agent_start" });
	store.applyEvent("local", { type: "agent_end", messages: [], willRetry: false });
	const host = document.createElement("div");
	const view = createRoot(host);
	try {
		await act(async () => view.render(<CompletionStatus />));
		expect(host.textContent).toBe("done");
		await mount();
		await tick(0);
		expect(closeLocal).toHaveBeenCalledExactlyOnceWith({ sessionId: "local", intent: "gc" });
		expect(openIds()).not.toContain("local");
		expect(useTranscriptStore.getState().bySession.local).toBeUndefined();
		expect(host.textContent).toBe("done");
		await act(async () => store.markCompletionSeen("local"));
		expect(host.textContent).toBe("idle");
		expect(useTranscriptStore.getState().bySession.local).toBeUndefined();
	} finally {
		await act(async () => view.unmount());
	}
});

it("restores unread on background reload but not after a new send or explicit close", async () => {
	const store = useTranscriptStore.getState();
	store.applyEvent("local", { type: "agent_start" });
	store.applyEvent("local", { type: "agent_end", messages: [], willRetry: false });
	await useSessionsStore.getState().unloadSession("local");
	installSessionBaseline("local", beginSessionBaseline("local"), {
		meta: session("local"),
		hydrationToken: "reopened",
		sequence: 0,
		permissionMode: "default",
		transcript: emptyTranscript(),
	});
	expect(useTranscriptStore.getState().bySession.local?.unseenCompletion).toBe(true);
	store.reserveSend("local")?.();
	expect(useTranscriptStore.getState().bySession.local?.unseenCompletion).toBe(false);
	expect(useTranscriptStore.getState().unloadedCompletions.has("local")).toBe(false);
	store.applyEvent("local", { type: "agent_start" });
	store.applyEvent("local", { type: "agent_end", messages: [], willRetry: false });
	await useSessionsStore.getState().closeSession("local");
	expect(useTranscriptStore.getState().unloadedCompletions.has("local")).toBe(false);
});

it.each([false, true])("loadHistory preserves unread until viewed (unloaded: %s)", async (unloaded) => {
	const store = useTranscriptStore.getState();
	store.applyEvent("local", { type: "agent_start" });
	store.applyEvent("local", { type: "agent_end", messages: [], willRetry: false });
	if (unloaded) await useSessionsStore.getState().unloadSession("local");
	expect(useTranscriptStore.getState().unloadedCompletions.has("local")).toBe(unloaded);

	store.loadHistory("local", []);
	expect(useTranscriptStore.getState().bySession.local?.unseenCompletion).toBe(true);
	expect(useTranscriptStore.getState().unloadedCompletions.has("local")).toBe(false);

	store.markCompletionSeen("local");
	store.loadHistory("local", []);
	expect(useTranscriptStore.getState().bySession.local?.unseenCompletion).toBe(false);
});

it("clears unloaded completions only for the disconnected environment", async () => {
	getLoadedSessions.mockResolvedValue([]);
	await mount();
	connection("connected");
	await tick(0);
	const other = environmentEntityKey(peer, "done");
	useTranscriptStore.setState({ unloadedCompletions: new Set([key("done"), other, "done"]) });
	connection("disconnected");
	expect(useTranscriptStore.getState().unloadedCompletions).toEqual(new Set([other, "done"]));
});

it.each(["success", "failure"])("ignores a model load %s from a disconnected generation", async (result) => {
	getLoadedSessions.mockResolvedValue(remoteSummaries);
	const models = deferred<AvailableModel[]>();
	listModels.mockReturnValueOnce(models.promise);
	useSessionsStore.setState({ modelsByEnvironment: {} });
	await mount();
	connection("connected");
	await tick(0);
	expect(listModels).toHaveBeenCalledOnce();
	connection("disconnected");
	if (result === "success") models.resolve([]);
	else models.reject(new Error("private remote model directory"));
	await tick(0);
	expect(useSessionsStore.getState().modelsByEnvironment).toEqual({});
	expect(useToastsStore.getState().toasts).toEqual([]);
	expect(reportDiagnostic).not.toHaveBeenCalled();
});

it("reports a current automatic model load failure privately, but still notifies on explicit retry", async () => {
	const log = vi.spyOn(console, "error").mockImplementation(() => {});
	const error = new Error("private remote model directory");
	getLoadedSessions.mockResolvedValue(remoteSummaries);
	listModels.mockRejectedValue(error);
	await mount();
	connection("connected");
	await tick(0);
	expect(useToastsStore.getState().toasts).toEqual([]);
	expect(log).not.toHaveBeenCalled();
	expect(reportDiagnostic).toHaveBeenCalledExactlyOnceWith({
		kind: "models-load-failed",
		connectionId: remote.connectionId,
	});

	await useSessionsStore.getState().loadModels(remote);
	expect(useToastsStore.getState().toasts).toMatchObject([
		{ titleKey: "toast.modelsLoadFailed", detail: error.message },
	]);
});

it.each([false, true])(
	"scopes cached-session reopen failure to current focus (navigated: %s)",
	async (navigated) => {
		const file = "/first.jsonl";
		const raw = { ...session("first"), sessionFile: file };
		const cached = { ...session(key("first")), sessionFile: key(file) };
		const transcript = emptyTranscript();
		transcript.messages = [{ kind: "user", id: "user-1", text: "Cached", images: [], timestamp: 1 }];
		useSessionsStore.setState({ sessions: [cached, session("local")], activeSessionId: cached.sessionId });
		useTranscriptStore.getState().loadHistory(cached.sessionId, transcript.messages);
		getLoadedSessions.mockResolvedValue(remoteSummaries.slice(1));
		verifySessionCatalog.mockResolvedValue([
			{ status: "present", reference: { sessionFile: file }, meta: raw },
		]);
		const opening = deferred<SessionMeta>();
		openSession.mockReturnValueOnce(opening.promise);
		await mount();
		connection("connected");
		await tick(0);
		expect(openSession).toHaveBeenCalledOnce();
		if (navigated) {
			useTranscriptStore.getState().loadHistory("local", []);
			useSessionsStore.getState().switchSession("local");
		}
		opening.reject(new Error("private remote path"));
		await tick(0);

		expect(useRemoteConnectionStore.getState().sessionRecovery).toEqual({
			environment: remote,
			state: "ready",
		});
		expect(useSessionsStore.getState().activeSessionId).toBe(navigated ? "local" : cached.sessionId);
		const entries = useTranscriptStore.getState().bySession;
		expect(entries.local?.historyLoadError).toBeUndefined();
		expect(useToastsStore.getState().toasts).toEqual([]);
		if (navigated) {
			expect(entries[cached.sessionId]?.historyLoadError).toBeUndefined();
			expect(reportDiagnostic).not.toHaveBeenCalled();
			return;
		}
		expect(entries[cached.sessionId]).toMatchObject({
			messages: transcript.messages,
			historyLoadError: expect.any(String),
		});
		expect(reportDiagnostic).toHaveBeenCalledExactlyOnceWith({
			kind: "active-history-failed",
			connectionId: remote.connectionId,
		});

		openSession.mockResolvedValueOnce(raw);
		getSessionBaseline.mockResolvedValueOnce({
			meta: raw,
			sequence: 0,
			permissionMode: "default",
			transcript,
		});
		await reloadSessionHistory(cached.sessionId);
		expect(getSessionBaseline).toHaveBeenCalledExactlyOnceWith({
			sessionId: "first",
			historyTurns: 4,
			imageMode: "references",
		});
		expect(useTranscriptStore.getState().bySession[cached.sessionId]?.historyLoadError).toBeUndefined();
		expect(useSessionsStore.getState().activeSessionId).toBe(cached.sessionId);
	},
);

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

it("runs a newly ready peer's GC on the next tick without duplicating a pending remote close", async () => {
	const pending = deferred<{ closed: boolean }>();
	const peerRecovery = deferred<LoadedSessionSummary[]>();
	getLoadedSessions.mockResolvedValue(remoteSummaries);
	getPeerSessions.mockReturnValue(peerRecovery.promise);
	closeRemote.mockReturnValueOnce(pending.promise);

	await mount();
	connection("connected", 1);
	await tick(20_000);
	const original = useRemoteConnectionStore.getState().status;
	expect(closeRemote).toHaveBeenCalledTimes(1);

	// The second host has the same raw session ID and attachment generation, but a different route.
	const peerStatus = { ...original, environment: peer, connectionId: peer.connectionId };
	onStatus?.({
		...peerStatus,
		revision: ++revision,
		connections: { [remote.connectionId]: original, [peer.connectionId]: peerStatus },
	});
	try {
		await tick(0);
		expect(closePeer).not.toHaveBeenCalled();
		peerRecovery.resolve(remoteSummaries.slice(0, 1));
		await tick(0);
		expect(openIds()).toContain(environmentEntityKey(peer, "first"));
		expect(closePeer).not.toHaveBeenCalled();
		await tick(20_000);
		expect(closePeer).toHaveBeenCalledExactlyOnceWith({
			sessionId: "first",
			intent: "gc",
			boundary: { epoch: "test-main", generation: 1 },
		});
		expect(closeRemote).toHaveBeenCalledExactlyOnceWith({
			sessionId: "first",
			intent: "gc",
			boundary: { epoch: "test-main", generation: 1 },
		});
		expect(openIds()).toContain(key("first"));
		expect(openIds()).not.toContain(environmentEntityKey(peer, "first"));
	} finally {
		pending.resolve({ closed: true });
		await tick(0);
	}
	expect(closeRemote.mock.calls.map(([input]) => input.sessionId)).toEqual(["first", "second"]);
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

it("keeps the session visible and only reports a diagnostic when a remote unload outcome is unknown", async () => {
	const op = { instanceId: "fixture-instance-with-a-long-id", epoch: 1, sequence: 2 };
	const id = `${op.instanceId}:${op.epoch}:${op.sequence}`;
	const replyLost = new Error(
		`Error invoking remote method 'session:close': Error: ${REMOTE_OUTCOME_UNKNOWN} Remote operation outcome may be unknown; check server state before retrying (${id})`,
	);
	getLoadedSessions.mockResolvedValue(remoteSummaries);
	closeRemote.mockRejectedValueOnce(replyLost);

	await mount();
	connection("connected", 1);
	await tick(20_000);
	expect(closeRemote.mock.calls.map(([input]) => input.sessionId)).toEqual(["first", "second"]);
	expect(openIds()).toContain(key("first"));
	expect(reportDiagnostic).toHaveBeenCalledExactlyOnceWith({
		kind: "unload-outcome-unknown",
		connectionId: "company",
	});
	expect(useToastsStore.getState().toasts).toEqual([]);
});

it("keeps the original feedback for a local unload failure", async () => {
	vi.spyOn(console, "error").mockImplementation(() => {});
	closeLocal.mockRejectedValueOnce(new Error("local close failed"));
	await mount();
	expect(openIds()).toContain("local");
	expect(useToastsStore.getState().toasts).toEqual([
		expect.objectContaining({ titleKey: "toast.closeFailed" }),
	]);
	expect(reportDiagnostic).not.toHaveBeenCalled();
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
