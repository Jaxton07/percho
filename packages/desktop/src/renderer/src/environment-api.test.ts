import {
	composerDocumentFromText,
	type EnvironmentRef,
	emptyTranscript,
	environmentEntityKey,
	environmentEntityRef,
	environmentKey,
	goalElapsedMs,
	LOCAL_ENVIRONMENT,
	messagesToUIMessages,
	reduceEvent,
	type SessionGoal,
} from "@percho/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => {
	const makeApi = () => {
		const events = new Set<(payload: unknown) => void>();
		const permissions = new Set<(payload: unknown) => void>();
		const logins = new Set<(payload: unknown) => void>();
		const meta = {
			sessionId: "same-id",
			sessionFile: "/same/history.jsonl",
			cwd: "/same",
			active: true,
			messageCount: 0,
			createdAt: 1,
		};
		return {
			events,
			permissions,
			logins,
			startProviderLogin: vi.fn(async () => {}),
			respondProviderLogin: vi.fn(async () => {}),
			cancelProviderLogin: vi.fn(async () => {}),
			onProviderLoginEvent: vi.fn((cb: (payload: unknown) => void) => {
				logins.add(cb);
				return () => {
					logins.delete(cb);
				};
			}),
			archiveSession: vi.fn(async () => ({
				sessionId: "same-id",
				sessionFile: "/same/history.jsonl",
				archived: true,
				revision: 1,
			})),
			unarchiveSession: vi.fn(async () => ({
				sessionId: "same-id",
				sessionFile: "/same/history.jsonl",
				archived: false,
				revision: 2,
			})),
			previewSessionProjectDeletion: vi.fn(async () => ({
				cwd: "/same",
				token: "opaque",
				sessionCount: 2,
				archivedCount: 1,
			})),
			deleteSessionProject: vi.fn(async () => ({
				deleted: ["same-id"],
				failed: [{ sessionId: "other", error: "literal error" }],
			})),
			getPackageInventory: vi.fn(
				async (): Promise<import("@percho/shared").PackageInventory> => ({
					packages: [],
					project: { path: "/same/project" },
				}),
			),
			getBuiltinCapabilities: vi.fn(async () => [
				{ id: "codemode", name: "codemode", description: "Code execution", available: true },
			]),
			removePackage: vi.fn(async () => {}),
			updatePackage: vi.fn(
				async (): Promise<import("@percho/shared").PackageUpdateResult> => ({
					status: "failed",
					stage: "context",
					error: "original context unavailable",
				}),
			),
			getDailyDir: vi.fn(async (): Promise<string | null> => "/same/daily"),
			verifySessionCatalog: vi.fn(
				async ({ references }: { references: { sessionId?: string; sessionFile?: string }[] }) =>
					references.map((reference) => ({
						reference,
						status: "present" as const,
						meta: { ...meta, sessionFile: reference.sessionFile ?? meta.sessionFile },
					})),
			),
			createSession: vi.fn(async () => meta),
			openSession: vi.fn(async (): Promise<import("@percho/shared").SessionMeta> => meta),
			getSessionMessages: vi.fn(async (): Promise<unknown[]> => []),
			getSessionHistoryPage: vi.fn(async (): Promise<unknown> => ({ messages: [], history: {} })),
			getSessionNavigation: vi.fn(async (): Promise<unknown> => ({ generation: "generation", entries: [] })),
			getSessionImage: vi.fn(async () => ({ data: "cmVtb3Rl", mimeType: "image/png" })),
			setViewedSubagent: vi.fn(async () => {}),
			setSkillEnabled: vi.fn(async () => ({ skills: [], pending: ["busy"], failed: ["other"] })),
			setSessionGoal: vi.fn(async () => {}),
			getSessionBaseline: vi.fn(
				async (): Promise<import("@percho/shared").SessionBaseline> => ({
					hydrationToken: "open-token",
					meta,
					sequence: 0,
					permissionMode: "default",
					transcript: {
						messages: [],
						streaming: null,
						phase: "idle",
						agentActive: false,
						unseenCompletion: false,
						pendingMessages: [],
						compacting: false,
						compactionPause: null,
						summarizationRetry: null,
						todos: [],
						pendingLlmError: null,
						retrying: null,
					},
				}),
			),
			getPendingInteractions: vi.fn(
				async (): Promise<unknown> => ({ revision: 0, permissions: [], dialogs: [], trust: [] }),
			),
			getLoadedSessions: vi.fn(
				async (): Promise<import("@percho/shared").LoadedSessionSummary[]> => [
					{
						meta,
						sequence: 0,
						permissionMode: "default",
						pendingMessages: [],
						streaming: false,
						compacting: false,
					},
				],
			),
			getFollowUpMessages: vi.fn(async () => []),
			getTodos: vi.fn(async () => []),
			getPermissionMode: vi.fn(async () => "default"),
			setPermissionMode: vi.fn(async () => {}),
			markSessionHistoryReady: vi.fn(async () => {}),
			ensureProjectTrust: vi.fn(async () => true),
			prompt: vi.fn(async () => {}),
			startSessionMediaCompaction: vi.fn(async () => ({ jobId: "job" })),
			startSessionMediaRestore: vi.fn(async () => ({ jobId: "job" })),
			resumeSessionMediaJob: vi.fn(async () => ({ jobId: "job" })),
			abandonSessionMediaJob: vi.fn(async () => ({ jobId: "job" })),
			getSessionMediaTransaction: vi.fn(async () => null),
			abort: vi.fn(async () => {}),
			respondPermission: vi.fn(async () => {}),
			saveUiState: vi.fn(async () => {}),
			onEvent: vi.fn((cb: (payload: unknown) => void) => {
				events.add(cb);
				return () => {
					events.delete(cb);
				};
			}),
			onPermissionRequest: vi.fn((cb: (payload: unknown) => void) => {
				permissions.add(cb);
				return () => {
					permissions.delete(cb);
				};
			}),
		};
	};
	const remote = makeApi(),
		remoteB = makeApi(),
		local = makeApi();
	return {
		remote,
		remoteB,
		local: {
			...local,
			forEnvironment: vi.fn((environment: { kind: string; connectionId?: string }) =>
				environment.kind === "local" ? local : environment.connectionId === "other" ? remoteB : remote,
			),
		},
	};
});
vi.mock("./api", () => ({ getPi: () => fixture.local }));

import type { PackageInventory, ReferenceImage, SessionMeta } from "@percho/shared";
import { CHANNEL_TABLE, SUBSCRIPTION_TABLE } from "@percho/shared";
import { createEnvironmentApi } from "../../preload/environment-api";
import { getExecutionApi, subscribeExecutionEnvironments } from "./environment-api";
import { registerEnvironment } from "./environment-registry";
import { NEW_SESSION_DRAFT_KEY, newSessionDraftKey, useDraftStore } from "./stores/drafts";
import {
	acceptSessionEvent,
	beginSessionBaseline,
	pauseEnvironmentEvents,
	resumeEnvironmentEvents,
	resumeSessionBaseline,
} from "./stores/session-event-boundary";
import { clearSessionHistory } from "./stores/session-history";
import { loadOlderHistory } from "./stores/session-history-paging";
import { useSessionWorkspaceStore } from "./stores/session-workspace";
import {
	invalidateEnvironmentSessions,
	synchronizeEnvironmentSessions,
	useSessionsStore,
} from "./stores/sessions";
import { useTranscriptStore } from "./stores/transcript";

// Required mapped keys include optional fields; excess-property checks reject stale names.
type Classification<T> = { [K in keyof T]-?: "identity" | "literal" };
const sessionFields = {
	modelDiagnostic: "literal",
	modelFallbackMessage: "literal",
	sessionId: "identity",
	sessionFile: "identity",
	cwd: "identity",
	name: "literal",
	modelLabel: "literal",
	model: "literal",
	thinkingLevel: "literal",
	active: "literal",
	readOnly: "literal",
	messageCount: "literal",
	createdAt: "literal",
	modifiedAt: "literal",
	archivedAt: "literal",
	archiveRevision: "literal",
	archiveCleanupPending: "literal",
} satisfies Classification<SessionMeta>;
const imageFields = {
	kind: "literal",
	ownerSessionId: "identity",
	id: "literal",
	revision: "literal",
	mimeType: "literal",
	byteLength: "literal",
} satisfies Classification<ReferenceImage>;
const projectFields = { path: "identity", error: "literal" } satisfies Classification<
	NonNullable<PackageInventory["project"]>
>;

// Independent hypothetical evolution: the omission must itself be a type error.
// @ts-expect-error futureOwner is not classified
const missingFutureField: Classification<{ id: string; futureOwner?: string }> = { id: "identity" };
// @ts-expect-error deleted fields cannot remain in the classification
const deletedField = { id: "identity", oldOwner: "identity" } satisfies Classification<{ id: string }>;
const oldClassification = { id: "identity", oldOwner: "identity" } as const;
// @ts-expect-error the renamed newOwner is missing, even if the old name remains
const renamedField: Classification<{ id: string; newOwner?: string }> = oldClassification;
void [sessionFields, imageFields, projectFields, missingFutureField, deletedField, renamedField];

it("shares one event bridge per environment and releases it with the last subscriber", () => {
	const api = getExecutionApi(LOCAL_ENVIRONMENT);
	const first = vi.fn();
	const second = vi.fn();
	const offFirst = api.onEvent(first);
	const offSecond = api.onEvent(second);
	expect(fixture.local.events.size).toBe(1);
	const event = { sessionId: "same-id", sequence: 1, event: { type: "subagent_update", runs: [] } };
	for (const notify of fixture.local.events) notify(event);
	expect(first).toHaveBeenCalledTimes(1);
	expect(second).toHaveBeenCalledTimes(1);
	offFirst();
	expect(fixture.local.events.size).toBe(1);
	offSecond();
	expect(fixture.local.events.size).toBe(0);
	const offAgain = api.onEvent(first);
	expect(fixture.local.events.size).toBe(1);
	offAgain();
});

const remote: EnvironmentRef = { kind: "ssh", connectionId: "company", environmentId: "remote-data" };
const disposers: Array<() => void> = [];

describe("远端登录路由", () => {
	it("登录、应答、取消与结果订阅保持原目标，流程和提示 ID 不改写", async () => {
		const api = getExecutionApi(remote);
		const notify = vi.fn();
		const off = api.onProviderLoginEvent(notify);
		try {
			await api.startProviderLogin({ loginId: "login", providerId: "codex" });
			await api.respondProviderLogin({ loginId: "login", promptId: "manual", value: "callback" });
			await api.cancelProviderLogin({ loginId: "login" });
			const payload = { loginId: "login", kind: "result", result: { ok: true } };
			for (const listener of fixture.remote.logins) listener(payload);
			expect(notify).toHaveBeenCalledWith(payload);
			expect(fixture.remote.startProviderLogin).toHaveBeenCalledWith({
				loginId: "login",
				providerId: "codex",
			});
			expect(fixture.remote.respondProviderLogin).toHaveBeenCalledWith({
				loginId: "login",
				promptId: "manual",
				value: "callback",
			});
			expect(fixture.remote.cancelProviderLogin).toHaveBeenCalledWith({ loginId: "login" });
			expect(fixture.local.startProviderLogin).not.toHaveBeenCalled();
		} finally {
			off();
		}
		expect(fixture.remote.logins.size).toBe(0);
	});
	it("同步恢复期间仍可回答/取消已有登录，但不能开始新登录", async () => {
		const api = getExecutionApi(remote);
		pauseEnvironmentEvents(remote);
		try {
			await expect(api.startProviderLogin({ loginId: "new", providerId: "codex" })).rejects.toThrow(
				"synchronizing",
			);
			await expect(
				api.respondProviderLogin({ loginId: "login", promptId: "manual", value: "callback" }),
			).resolves.toBeUndefined();
			await expect(api.cancelProviderLogin({ loginId: "login" })).resolves.toBeUndefined();
		} finally {
			resumeEnvironmentEvents(remote);
		}
	});
});

describe("preload 远端事件代次隔离", () => {
	it.each(["disconnected", "connecting", "connected"])(
		"已知旧 %s 时订阅重新建立基线后才读取历史",
		async (state) => {
			const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
			let release!: (value: unknown) => void;
			const fresh = new Promise<unknown>((resolve) => {
				release = resolve;
			});
			const connected = {
				state: "connected",
				epoch: "run",
				generation: 2,
				revision: 2,
				connectionId: remote.connectionId,
				environment: remote,
			};
			let queries = 0;
			const ipc = {
				invoke: vi.fn((channel: string) => {
					if (channel === CHANNEL_TABLE.remoteGetStatus.channel)
						return ++queries === 1
							? Promise.resolve({ ...connected, state, generation: 1, revision: 1 })
							: fresh;
					return Promise.resolve([]);
				}),
				on: vi.fn((channel: string, listener: (...args: unknown[]) => void) => {
					listeners.set(channel, [...(listeners.get(channel) ?? []), listener]);
				}),
				removeListener: vi.fn(),
			};
			const api = createEnvironmentApi(ipc, remote);
			if (state === "connected") await api.listAllSessions();
			else await expect(api.listAllSessions()).rejects.toThrow("not connected");
			const changed = vi.fn();
			api.onChannelDataChanged(changed);
			api.onChannelDataChanged(vi.fn());
			const snapshot = api.getChannelHistory({ databaseId: "db", projectRoot: "/project", topic: "topic" });
			await Promise.resolve();
			expect(queries).toBe(2);
			expect(ipc.invoke).not.toHaveBeenCalledWith(CHANNEL_TABLE.getChannelHistory.channel, expect.anything());
			release(connected);
			await snapshot;
			for (const listener of listeners.get(SUBSCRIPTION_TABLE.onChannelDataChanged.channel) ?? [])
				listener({}, "change", remote, { epoch: "run", generation: 2 });
			expect(changed).toHaveBeenCalledExactlyOnceWith("change");
		},
	);

	it("连接中的状态事件不能提前放行频道快照", async () => {
		const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
		let release!: (value: unknown) => void;
		const baseline = new Promise<unknown>((resolve) => {
			release = resolve;
		});
		const ipc = {
			invoke: vi.fn((channel: string) =>
				channel === CHANNEL_TABLE.remoteGetStatus.channel ? baseline : Promise.resolve([]),
			),
			on: vi.fn((channel: string, listener: (...args: unknown[]) => void) => {
				listeners.set(channel, [...(listeners.get(channel) ?? []), listener]);
			}),
			removeListener: vi.fn(),
		};
		const api = createEnvironmentApi(ipc, remote);
		api.onChannelDataChanged(vi.fn());
		const snapshot = api.getChannelHistory({ databaseId: "db", projectRoot: "/p", topic: "t" });
		const status = {
			epoch: "run",
			generation: 1,
			revision: 1,
			connectionId: remote.connectionId,
			environment: remote,
		};
		for (const listener of listeners.get(SUBSCRIPTION_TABLE.onRemoteConnectionStatus.channel) ?? [])
			listener({}, { ...status, state: "connecting" });
		await Promise.resolve();
		await Promise.resolve();
		expect(ipc.invoke).not.toHaveBeenCalledWith(CHANNEL_TABLE.getChannelHistory.channel, expect.anything());
		release({ ...status, state: "connected", revision: 2 });
		await snapshot;
	});

	it("未连接的基线不能执行远端查询，后续连接后可以重试", async () => {
		let attempts = 0;
		const status = {
			epoch: "run",
			generation: 1,
			revision: 1,
			connectionId: remote.connectionId,
			environment: remote,
		};
		const ipc = {
			invoke: vi.fn((channel: string) =>
				channel !== CHANNEL_TABLE.remoteGetStatus.channel
					? Promise.resolve([])
					: Promise.resolve({
							...status,
							state: ++attempts === 1 ? "disconnected" : "connected",
							revision: attempts,
						}),
			),
			on: vi.fn(),
			removeListener: vi.fn(),
		};
		const api = createEnvironmentApi(ipc, remote);
		await expect(api.getChannelDirectory({})).rejects.toThrow("not connected");
		expect(ipc.invoke).not.toHaveBeenCalledWith(CHANNEL_TABLE.getChannelDirectory.channel, expect.anything());
		await expect(api.getChannelDirectory({})).resolves.toEqual([]);
	});

	it("非法状态不能污染版本，同版本合法基线可重试", async () => {
		let attempts = 0;
		const ipc = {
			invoke: vi.fn((channel: string) =>
				channel !== CHANNEL_TABLE.remoteGetStatus.channel
					? Promise.resolve([])
					: Promise.resolve(
							++attempts === 1
								? { state: "bogus", epoch: "run", generation: 1, revision: 1 }
								: {
										state: "connected",
										epoch: "run",
										generation: 1,
										revision: 1,
										connectionId: remote.connectionId,
										environment: remote,
									},
						),
			),
			on: vi.fn(),
			removeListener: vi.fn(),
		};
		const api = createEnvironmentApi(ipc, remote);
		await expect(api.listAllSessions()).rejects.toThrow("Invalid remote status baseline");
		await expect(api.listAllSessions()).resolves.toEqual([]);
	});
	it("频道快照等待状态基线，快照后的唯一变更可达监听器", async () => {
		let release!: (value: unknown) => void;
		const baseline = new Promise<unknown>((resolve) => {
			release = resolve;
		});
		const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
		const ipc = {
			invoke: vi.fn((channel: string) =>
				channel === CHANNEL_TABLE.remoteGetStatus.channel ? baseline : Promise.resolve([]),
			),
			on: vi.fn((channel: string, listener: (...args: unknown[]) => void) => {
				listeners.set(channel, [...(listeners.get(channel) ?? []), listener]);
			}),
			removeListener: vi.fn(),
		};
		const api = createEnvironmentApi(ipc, remote);
		const changed = vi.fn();
		api.onChannelDataChanged(changed);
		const snapshot = api.getChannelDirectory({});
		await Promise.resolve();
		expect(ipc.invoke).not.toHaveBeenCalledWith(CHANNEL_TABLE.getChannelDirectory.channel, expect.anything());
		release({
			state: "connected",
			revision: 1,
			epoch: "run",
			generation: 1,
			connectionId: remote.connectionId,
			environment: remote,
		});
		await snapshot;
		for (const listener of listeners.get(SUBSCRIPTION_TABLE.onChannelDataChanged.channel) ?? []) {
			listener({}, "change", remote, { epoch: "run", generation: 1 });
		}
		expect(changed).toHaveBeenCalledExactlyOnceWith("change");
	});
	it("快照完成后的唯一变更不会在延迟基线期间丢失", async () => {
		let release!: (value: unknown) => void;
		const baseline = new Promise<unknown>((resolve) => {
			release = resolve;
		});
		const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
		const ipc = {
			invoke: vi.fn((channel: string) =>
				channel === CHANNEL_TABLE.remoteGetStatus.channel ? baseline : Promise.resolve([]),
			),
			on: vi.fn((channel: string, listener: (...args: unknown[]) => void) => {
				listeners.set(channel, [...(listeners.get(channel) ?? []), listener]);
			}),
			removeListener: vi.fn(),
		};
		const api = createEnvironmentApi(ipc, remote);
		const changed = vi.fn();
		api.onChannelDataChanged(changed);
		const snapshot = api.getChannelDirectory({}).then(() => {
			for (const listener of listeners.get(SUBSCRIPTION_TABLE.onChannelDataChanged.channel) ?? [])
				listener({}, "only change", remote, { epoch: "run", generation: 1 });
		});
		await Promise.resolve();
		await Promise.resolve();
		release({
			state: "connected",
			revision: 1,
			epoch: "run",
			generation: 1,
			connectionId: remote.connectionId,
			environment: remote,
		});
		await snapshot;
		expect(changed).toHaveBeenCalledExactlyOnceWith("only change");
	});

	it("状态查询失败或无效时明确失败并可重试，本机不等待", async () => {
		let attempt = 0;
		const ipc = {
			invoke: vi.fn((channel: string) => {
				if (channel !== CHANNEL_TABLE.remoteGetStatus.channel) return Promise.resolve("snapshot");
				attempt++;
				if (attempt === 1) return Promise.reject(new Error("status failed"));
				if (attempt === 2) return Promise.resolve({ epoch: "", generation: 1, revision: 1 });
				return Promise.resolve({
					state: "connected",
					epoch: "run",
					generation: 1,
					revision: 1,
					connectionId: remote.connectionId,
					environment: remote,
				});
			}),
			on: vi.fn(),
			removeListener: vi.fn(),
		};
		const api = createEnvironmentApi(ipc, remote);
		const local = createEnvironmentApi(ipc, LOCAL_ENVIRONMENT);
		const first = api.listAllSessions();
		await expect(local.listAllSessions()).resolves.toBe("snapshot");
		await expect(first).rejects.toThrow("status failed");
		await expect(api.listAllSessions()).rejects.toThrow("Invalid remote status baseline");
		await expect(api.listAllSessions()).resolves.toBe("snapshot");
	});

	it("旧查询响应不能解除新订阅的屏障", async () => {
		const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
		const releases: Array<(value: unknown) => void> = [];
		const ipc = {
			invoke: vi.fn((channel: string) =>
				channel === CHANNEL_TABLE.remoteGetStatus.channel
					? new Promise<unknown>((resolve) => releases.push(resolve))
					: Promise.resolve([]),
			),
			on: vi.fn((channel: string, listener: (...args: unknown[]) => void) => {
				listeners.set(channel, [...(listeners.get(channel) ?? []), listener]);
			}),
			removeListener: vi.fn(),
		};
		const status = (revision: number) => ({
			state: "connected",
			epoch: "run",
			generation: revision,
			revision,
			connectionId: remote.connectionId,
			environment: remote,
		});
		const api = createEnvironmentApi(ipc, remote);
		api.onChannelDataChanged(vi.fn());
		for (const listener of listeners.get(SUBSCRIPTION_TABLE.onRemoteConnectionStatus.channel) ?? [])
			listener({}, status(2));
		await api.listAllSessions();
		api.onChannelDataChanged(vi.fn());
		const snapshot = api.getChannelHistory({ databaseId: "db", projectRoot: "/project", topic: "topic" });
		releases[0]?.(status(1));
		await Promise.resolve();
		await Promise.resolve();
		expect(ipc.invoke).not.toHaveBeenCalledWith(CHANNEL_TABLE.getChannelHistory.channel, expect.anything());
		releases[1]?.(status(3));
		await snapshot;
		expect(ipc.invoke).toHaveBeenCalledWith(CHANNEL_TABLE.getChannelHistory.channel, expect.anything());
	});

	it("状态事件先于旧查询返回时，只投递当前代次", async () => {
		let resolve!: (value: unknown) => void;
		const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
		const ipc = {
			invoke: vi.fn(
				() =>
					new Promise<unknown>((done) => {
						resolve = done;
					}),
			),
			on: vi.fn((channel: string, listener: (...args: unknown[]) => void) => {
				listeners.set(channel, [...(listeners.get(channel) ?? []), listener]);
			}),
			removeListener: vi.fn(),
		};
		const emit = (channel: string, ...args: unknown[]) => {
			for (const listener of listeners.get(channel) ?? []) listener({}, ...args);
		};
		const cb = vi.fn();
		const api = createEnvironmentApi(ipc, remote);
		api.onEvent(cb);
		const status = (generation: number) => ({
			state: "connected",
			revision: generation,
			epoch: "run",
			generation,
			connectionId: remote.connectionId,
			environment: remote,
		});
		const resolveBaseline = resolve;
		const pending = api.listAllSessions();
		emit(SUBSCRIPTION_TABLE.onRemoteConnectionStatus.channel, status(2));
		await vi.waitFor(() => expect(ipc.invoke).toHaveBeenCalledTimes(2));
		// The status event opens the gate even while the original query is unresolved.
		const executionResolve = resolve;
		executionResolve([]);
		await pending;
		resolveBaseline(status(1));
		await Promise.resolve();
		emit(SUBSCRIPTION_TABLE.onEvent.channel, "old", remote, { epoch: "run", generation: 1 });
		emit(SUBSCRIPTION_TABLE.onEvent.channel, "new", remote, { epoch: "run", generation: 2 });
		expect(ipc.invoke).toHaveBeenCalledWith(CHANNEL_TABLE.remoteGetStatus.channel, undefined);
		expect(cb.mock.calls).toEqual([["new"]]);
	});

	it("共享状态门禁隔离切换、重连、缺失或无效来源，同时保留本机事件", async () => {
		const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
		const ipc = {
			invoke: vi.fn(async () => ({
				state: "connected",
				revision: 1,
				epoch: "run",
				generation: 1,
				connectionId: remote.connectionId,
				environment: remote,
			})),
			on: vi.fn((channel: string, listener: (...args: unknown[]) => void) => {
				listeners.set(channel, [...(listeners.get(channel) ?? []), listener]);
			}),
			removeListener: vi.fn(),
		};
		const emit = (channel: string, ...args: unknown[]) => {
			for (const listener of listeners.get(channel) ?? []) listener({}, ...args);
		};
		const foreign = vi.fn(),
			local = vi.fn();
		createEnvironmentApi(ipc, remote).onEvent(foreign);
		createEnvironmentApi(ipc, LOCAL_ENVIRONMENT).onEvent(local);
		await Promise.resolve();
		const event = SUBSCRIPTION_TABLE.onEvent.channel;
		const status = SUBSCRIPTION_TABLE.onRemoteConnectionStatus.channel;
		const boundary = (generation: number) => ({ epoch: "run", generation });
		emit(event, "baseline", remote, boundary(1));
		emit(event, "no metadata", remote);
		emit(event, "bad metadata", remote, null);
		emit(event, "bad source", { kind: "invalid" }, boundary(1));
		emit(event, "local");
		const other = { ...remote, connectionId: "other" };
		emit(status, {
			state: "connected",
			revision: 2,
			...boundary(2),
			connectionId: other.connectionId,
			environment: other,
		});
		emit(event, "old A", remote, boundary(1));
		emit(status, {
			state: "connected",
			revision: 3,
			...boundary(3),
			connectionId: remote.connectionId,
			environment: remote,
		});
		emit(event, "queued A", remote, boundary(1));
		emit(event, "new A", remote, boundary(3));
		emit(status, {
			state: "reconnecting",
			revision: 4,
			...boundary(4),
			connectionId: remote.connectionId,
			environment: remote,
		});
		emit(event, "offline", remote, boundary(4));
		emit(status, {
			state: "connected",
			revision: 5,
			...boundary(4),
			connectionId: remote.connectionId,
			environment: remote,
		});
		emit(event, "before reconnect", remote, boundary(3));
		emit(event, "reconnected", remote, boundary(4));
		emit(status, {
			state: "connected",
			revision: 6,
			...boundary(4),
			connectionId: remote.connectionId,
			environment: null,
		});
		emit(event, "invalid status", remote, boundary(4));
		expect(foreign.mock.calls).toEqual([["baseline"], ["new A"], ["reconnected"], ["invalid status"]]);
		expect(local.mock.calls).toEqual([["local"]]);
		expect(ipc.invoke).toHaveBeenCalledTimes(1);
		expect(listeners.get(status)).toHaveLength(1);
	});
});

describe("目录操作的执行环境边界", () => {
	it("保留清单的字面字段及用户级缺省，且不修改原对象", async () => {
		const inventory = {
			packages: [
				{
					id: "/same",
					name: "/same",
					description: "/same",
					types: [],
					kind: "local" as const,
					source: "/same",
					scope: "project" as const,
					installedPath: "/same",
					status: "installed" as const,
					declarations: ["/same"],
				},
			],
			userError: "/same",
			project: { path: "/same", error: "/same" },
		};
		const original = structuredClone(inventory);
		fixture.remote.getPackageInventory.mockResolvedValueOnce(inventory);
		const api = getExecutionApi(remote);
		expect(await api.getPackageInventory({ projectPath: environmentEntityKey(remote, "/same") })).toEqual({
			...original,
			project: { path: environmentEntityKey(remote, "/same"), error: "/same" },
		});
		expect(inventory).toEqual(original);
		fixture.remote.getPackageInventory.mockResolvedValueOnce({ packages: [] });
		expect(await api.getPackageInventory({})).toEqual({ packages: [] });
	});
	it("keeps inventory project identity scoped to its owner without a session", async () => {
		const result = await getExecutionApi(remote).getPackageInventory({
			projectPath: environmentEntityKey(remote, "/same/project"),
		});
		expect(fixture.remote.getPackageInventory).toHaveBeenCalledExactlyOnceWith({
			projectPath: "/same/project",
		});
		expect(result.project?.path).toBe(environmentEntityKey(remote, "/same/project"));
		expect(fixture.local.getPackageInventory).not.toHaveBeenCalled();
	});
	it("rejects package writes carrying a project owned by another environment", async () => {
		await expect(
			getExecutionApi(remote).removePackage({
				source: "npm:demo",
				scope: "project",
				projectPath: environmentEntityKey(
					{ kind: "ssh", connectionId: "other", environmentId: "other-data" },
					"/same/project",
				),
			}),
		).rejects.toThrow();
		expect(fixture.remote.removePackage).not.toHaveBeenCalled();
		expect(fixture.local.removePackage).not.toHaveBeenCalled();
	});
	it("reads builtin capabilities only from the bound remote without a session", async () => {
		expect(await getExecutionApi(remote).getBuiltinCapabilities({})).toEqual([
			{ id: "codemode", name: "codemode", description: "Code execution", available: true },
		]);
		expect(fixture.remote.getBuiltinCapabilities).toHaveBeenCalledExactlyOnceWith({});
		expect(fixture.local.getBuiltinCapabilities).not.toHaveBeenCalled();
	});
	it("routes a package update to the captured remote project without a session and retains its failure", async () => {
		const result = await getExecutionApi(remote).updatePackage({
			source: "npm:demo",
			scope: "project",
			targetVersion: "2.0.0",
			projectPath: environmentEntityKey(remote, "/same/project"),
		});
		expect(fixture.remote.updatePackage).toHaveBeenCalledExactlyOnceWith({
			source: "npm:demo",
			scope: "project",
			targetVersion: "2.0.0",
			projectPath: "/same/project",
		});
		expect(fixture.local.updatePackage).not.toHaveBeenCalled();
		expect(result).toEqual({ status: "failed", stage: "context", error: "original context unavailable" });
	});
	it("只转换明确的会话和目录身份，保留预览 token 与错误文本", async () => {
		const api = getExecutionApi(remote);
		const sessionId = environmentEntityKey(remote, "same-id");
		const sessionFile = environmentEntityKey(remote, "/same/history.jsonl");
		const cwd = environmentEntityKey(remote, "/same");
		expect(await api.archiveSession({ sessionId, sessionFile, expectedRevision: 0 })).toMatchObject({
			sessionId,
			sessionFile,
		});
		expect(fixture.remote.archiveSession).toHaveBeenCalledWith({
			sessionId: "same-id",
			sessionFile: "/same/history.jsonl",
			expectedRevision: 0,
		});
		expect(await api.unarchiveSession({ sessionId, sessionFile, expectedRevision: 1 })).toMatchObject({
			sessionId,
			sessionFile,
		});
		expect(await api.previewSessionProjectDeletion({ cwd })).toMatchObject({ cwd, token: "opaque" });
		expect(await api.deleteSessionProject({ cwd, token: "opaque" })).toEqual({
			deleted: [sessionId],
			failed: [{ sessionId: environmentEntityKey(remote, "other"), error: "literal error" }],
		});
		expect(fixture.remote.deleteSessionProject).toHaveBeenCalledWith({ cwd: "/same", token: "opaque" });
	});
});

describe("媒体维护的执行环境边界", () => {
	it("远端导航请求只解包会话 ID，entryId 保持原始身份", async () => {
		const navigation = {
			generation: "g",
			entries: [{ entryId: "native-entry", ordinal: 0, excerpt: "text", timestamp: 1, images: 0 }],
		};
		fixture.remote.getSessionNavigation.mockResolvedValueOnce(navigation);
		const sessionId = environmentEntityKey(remote, "same-id"),
			result = await getExecutionApi(remote).getSessionNavigation({ sessionId });
		expect(fixture.remote.getSessionNavigation).toHaveBeenCalledExactlyOnceWith({ sessionId: "same-id" });
		expect(result).toEqual(navigation);
	});
	it("远端仅解包文件定位，不转换事务的原始幂等请求ID", async () => {
		const api = getExecutionApi(remote);
		const requestId = "maintenance-request";
		const compactionRequestId = "original-compaction";
		await api.startSessionMediaCompaction({
			sessionFile: environmentEntityKey(remote, "/remote/session.jsonl"),
			requestId,
			expectedHash: "hash",
			confirmed: true,
		});
		expect(fixture.remote.startSessionMediaCompaction).toHaveBeenCalledWith({
			sessionFile: "/remote/session.jsonl",
			requestId,
			expectedHash: "hash",
			confirmed: true,
		});
		await api.startSessionMediaRestore({ requestId, compactionRequestId, confirmed: true });
		expect(fixture.remote.startSessionMediaRestore).toHaveBeenCalledWith({
			requestId,
			compactionRequestId,
			confirmed: true,
		});
		await api.resumeSessionMediaJob({ requestId, confirmed: true });
		await api.abandonSessionMediaJob({ requestId, confirmed: true });
		await api.getSessionMediaTransaction({ requestId });
		expect(fixture.remote.resumeSessionMediaJob).toHaveBeenCalledWith({ requestId, confirmed: true });
		expect(fixture.remote.abandonSessionMediaJob).toHaveBeenCalledWith({ requestId, confirmed: true });
		expect(fixture.remote.getSessionMediaTransaction).toHaveBeenCalledWith({ requestId });
	});
});

describe("图片引用的执行环境边界", () => {
	it("基线活动态、历史与实时结果保留同一子代理和图片来源", async () => {
		const image = {
			kind: "reference" as const,
			ownerSessionId: "same-id",
			id: "/same",
			revision: "/same",
			mimeType: "image/png",
			byteLength: 42,
		};
		const run = {
			key: "/same",
			agent: "scout",
			status: "done" as const,
			sessionFile: "/same/child.jsonl",
			task: "/same",
		};
		const rawBaseline = await fixture.remote.getSessionBaseline();
		const baseline = {
			...rawBaseline,
			transcript: {
				...rawBaseline.transcript,
				subagents: [run],
				messages: [
					{ kind: "subagent" as const, id: "/same", runs: [run], timestamp: 1 },
					{
						kind: "image" as const,
						id: "/same",
						entryId: "/same",
						ownerSessionId: "same-id",
						images: [image],
						paths: ["/same"],
						timestamp: 1,
					},
				],
				streaming: {
					id: "/same",
					text: "/same",
					thinking: "",
					tools: [],
					pendingImages: [{ images: [image], paths: ["/same"], toolCallId: "/same" }],
					subagentRuns: [run],
					subagentByToolCallId: {},
					activeToolIndex: -1,
					toolByContentIndex: {},
					activity: [],
					textBlockIndex: null,
				},
			},
		};
		const original = structuredClone(baseline);
		fixture.remote.getSessionBaseline.mockResolvedValueOnce(baseline);
		const api = getExecutionApi(remote);
		const result = await api.getSessionBaseline({ sessionId: environmentEntityKey(remote, "same-id") });
		const scopedRun = { ...run, sessionFile: environmentEntityKey(remote, "/same/child.jsonl") };
		const scopedImage = { ...image, ownerSessionId: environmentEntityKey(remote, "same-id") };
		expect(result.transcript.messages).toEqual([
			{ ...baseline.transcript.messages[0], runs: [scopedRun] },
			{
				...baseline.transcript.messages[1],
				ownerSessionId: scopedImage.ownerSessionId,
				images: [scopedImage],
			},
		]);
		expect(result.transcript.subagents).toEqual([scopedRun]);
		expect(result.transcript.streaming).toEqual({
			...baseline.transcript.streaming,
			subagentRuns: [scopedRun],
			pendingImages: [{ images: [scopedImage], paths: ["/same"], toolCallId: "/same" }],
		});
		expect(baseline).toEqual(original);
		const received = vi.fn();
		const off = api.onEvent(received);
		const details = {
			results: [{ agent: "scout", sessionFile: "/same/child.jsonl", task: "/same" }],
			images: [image],
		};
		for (const type of ["tool_execution_update", "tool_execution_end"] as const) {
			const field = type === "tool_execution_update" ? "partialResult" : "result";
			const payload = {
				sessionId: "same-id",
				event: {
					type,
					toolCallId: "/same",
					[field]: { content: [{ type: "text", text: "/same" }], details },
				},
			};
			const copy = structuredClone(payload);
			for (const cb of fixture.remote.events) cb(payload);
			expect(received).toHaveBeenLastCalledWith({
				sessionId: scopedImage.ownerSessionId,
				event: {
					type,
					toolCallId: "/same",
					[field]: {
						content: [{ type: "text", text: "/same" }],
						details: {
							results: [{ agent: "scout", sessionFile: scopedRun.sessionFile, task: "/same" }],
							images: [scopedImage],
						},
					},
				},
			});
			expect(payload).toEqual(copy);
		}
		off();
		for (const cb of fixture.remote.events) cb({ sessionId: "same-id", event: { type: "agent_end" } });
		expect(received).toHaveBeenCalledTimes(2);
	});
	it("历史引用绑定返回它的环境，混合内联内容不被改造成定位符", async () => {
		const reference = {
			kind: "reference",
			ownerSessionId: "same-id",
			id: "entry:r:show:0",
			revision: "version",
			mimeType: "image/png",
		};
		fixture.remote.getSessionMessages.mockResolvedValueOnce([
			{
				role: "image",
				timestamp: 1,
				images: [reference, { data: "AQID", mimeType: "image/png" }],
				paths: [],
			},
		]);
		const messages = await getExecutionApi(remote).getSessionMessages({
			sessionId: environmentEntityKey(remote, "same-id"),
			imageMode: "references",
		});
		expect(messages.find((message) => message.role === "image")?.images).toEqual([
			{ ...reference, ownerSessionId: environmentEntityKey(remote, "same-id") },
			{ data: "AQID", mimeType: "image/png" },
		]);
		expect(fixture.local.getSessionMessages).not.toHaveBeenCalled();
	});
	it("远端旧页图片与子代理定位沿用首屏的环境边界，游标和任意正文保持原样", async () => {
		const reference = {
			kind: "reference",
			ownerSessionId: "same-id",
			id: "entry:older:show:0",
			revision: "version",
			mimeType: "image/png",
		};
		const history = {
			generation: "snapshot",
			sourceVersion: "version",
			hydrationToken: "open",
			hasOlder: true,
			cursor: "opaque:/same/native:cursor",
			firstEntryId: "older",
			pageEntries: 3,
			pageTurns: 1,
		};
		fixture.remote.getSessionHistoryPage.mockResolvedValueOnce({
			history,
			messages: [
				{
					kind: "image",
					id: "entry:image:0",
					entryId: "older",
					ownerSessionId: "same-id",
					images: [reference, { data: "AQID", mimeType: "image/png" }],
					paths: [],
					timestamp: 1,
				},
				{
					kind: "user",
					id: "entry:user:0",
					entryId: "user",
					text: "/same/child.jsonl",
					images: [reference],
					timestamp: 1,
				},
				{
					kind: "subagent",
					id: "entry:child:0",
					timestamp: 1,
					runs: [
						{
							key: "child-key",
							agent: "scout",
							status: "done",
							sessionFile: "/same/child.jsonl",
							task: "/same/child.jsonl",
						},
					],
				},
			],
		});
		const api = getExecutionApi(remote),
			sessionId = environmentEntityKey(remote, "same-id"),
			page = await api.getSessionHistoryPage({ sessionId, cursor: history.cursor });
		expect(fixture.remote.getSessionHistoryPage).toHaveBeenCalledExactlyOnceWith({
			sessionId: "same-id",
			cursor: history.cursor,
		});
		expect(page.history).toEqual(history);
		const image = page.messages.find((message) => message.kind === "image"),
			user = page.messages.find((message) => message.kind === "user"),
			child = page.messages.find((message) => message.kind === "subagent");
		expect(image?.ownerSessionId).toBe(sessionId);
		expect(image?.images).toEqual([
			{ ...reference, ownerSessionId: sessionId },
			{ data: "AQID", mimeType: "image/png" },
		]);
		expect(user?.images[0]).toEqual({ ...reference, ownerSessionId: sessionId });
		expect(user?.text).toBe("/same/child.jsonl");
		expect(child?.runs[0]?.sessionFile).toBe(environmentEntityKey(remote, "/same/child.jsonl"));
		expect(child?.runs[0]?.task).toBe("/same/child.jsonl");
		await getExecutionApi(sessionId).getSessionImage({
			sessionId,
			imageId: reference.id,
			revision: reference.revision,
		});
		expect(fixture.remote.getSessionImage).toHaveBeenCalledWith({
			sessionId: "same-id",
			imageId: reference.id,
			revision: reference.revision,
		});
		expect(fixture.local.getSessionHistoryPage).not.toHaveBeenCalled();
		expect(fixture.local.getSessionImage).not.toHaveBeenCalled();
	});
	it("同名本机/远端会话单图只走引用所属环境，失败没有本机或路径回退", async () => {
		const api = getExecutionApi(remote),
			args = {
				sessionId: environmentEntityKey(remote, "same-id"),
				imageId: "entry:r:show:0",
				revision: "version",
			};
		expect(await api.getSessionImage(args)).toEqual({ data: "cmVtb3Rl", mimeType: "image/png" });
		expect(fixture.remote.getSessionImage).toHaveBeenCalledWith({ ...args, sessionId: "same-id" });
		fixture.remote.getSessionImage.mockRejectedValueOnce(new Error("remote missing"));
		await expect(api.getSessionImage(args)).rejects.toThrow("remote missing");
		expect(fixture.local.getSessionImage).not.toHaveBeenCalled();
		const other = { ...remote, environmentId: "another" };
		await expect(
			api.getSessionImage({ ...args, sessionId: environmentEntityKey(other, "same-id") }),
		).rejects.toThrow();
		expect(fixture.remote.getSessionImage).toHaveBeenCalledTimes(2);
	});
});

beforeEach(() => {
	vi.clearAllMocks();
	fixture.local.events.clear();
	fixture.remote.events.clear();
	fixture.local.permissions.clear();
	fixture.remote.permissions.clear();
	fixture.remote.getSessionMessages.mockResolvedValue([]);
	fixture.remote.getSessionHistoryPage.mockReset().mockResolvedValue({ messages: [], history: {} });
	fixture.local.getSessionHistoryPage.mockReset().mockResolvedValue({ messages: [], history: {} });
	fixture.remote.getSessionNavigation
		.mockReset()
		.mockResolvedValue({ generation: "generation", entries: [] });
	fixture.local.getSessionNavigation.mockReset().mockResolvedValue({ generation: "generation", entries: [] });
	fixture.remote.getSessionImage.mockReset().mockResolvedValue({ data: "cmVtb3Rl", mimeType: "image/png" });
	for (const session of useSessionsStore.getState().sessions) clearSessionHistory(session.sessionId);
	useSessionsStore.setState({
		sessions: [],
		activeSessionId: null,
		newSessionDraft: null,
		cwd: null,
		permissionModes: {},
		modelPreferencesByEnvironment: {},
		lastUsedModel: null,
		lastUsedThinkingLevel: "medium",
		lastUsedAt: {},
	});
	useTranscriptStore.setState({ bySession: {} });
	useDraftStore.setState({ bySession: {}, failedBySession: {}, pendingBySession: {}, errorsBySession: {} });
	useSessionWorkspaceStore.setState({ members: [], activeFile: null, epoch: 0 });
});
afterEach(() => {
	for (const dispose of disposers.splice(0).reverse()) dispose();
});

describe("session ownership through the actual renderer execution boundary", () => {
	it("三个环境的同名会话与目录独立，所有元数据字面字段不变", async () => {
		const other: EnvironmentRef = { kind: "ssh", connectionId: "other", environmentId: "other-data" };
		const meta: SessionMeta = {
			sessionId: "same-id",
			sessionFile: "/same/history.jsonl",
			cwd: "/same",
			name: "/same",
			modelLabel: "/same",
			model: { provider: "/same", modelId: "/same" },
			thinkingLevel: "/same",
			modelDiagnostic: "/same",
			modelFallbackMessage: "/same",
			active: true,
			readOnly: true,
			messageCount: 2,
			createdAt: 1,
			modifiedAt: 3,
			archivedAt: 4,
			archiveRevision: 5,
			archiveCleanupPending: true,
		};
		const original = structuredClone(meta);
		fixture.local.openSession.mockResolvedValueOnce(meta);
		fixture.remote.openSession.mockResolvedValueOnce(meta);
		fixture.remoteB.openSession.mockResolvedValueOnce(meta);
		const environments = [LOCAL_ENVIRONMENT, remote, other];
		const results = await Promise.all(
			environments.map((environment) =>
				getExecutionApi(environment).openSession({
					filePath: environmentEntityKey(environment, "/same/history.jsonl"),
				}),
			),
		);
		for (const [i, environment] of environments.entries()) {
			expect(results[i]).toEqual({
				...original,
				sessionId: environmentEntityKey(environment, "same-id"),
				cwd: environmentEntityKey(environment, "/same"),
				sessionFile: environmentEntityKey(environment, "/same/history.jsonl"),
			});
		}
		expect(new Set(results.map((result) => result.sessionId)).size).toBe(3);
		for (const api of [fixture.local, fixture.remote, fixture.remoteB])
			expect(api.openSession).toHaveBeenCalledWith({ filePath: "/same/history.jsonl" });
		expect(meta).toEqual(original);
		const minimal: SessionMeta = {
			sessionId: "same-id",
			cwd: "/same",
			active: false,
			messageCount: 0,
			createdAt: 1,
		};
		fixture.remote.openSession.mockResolvedValueOnce(minimal);
		expect(
			await getExecutionApi(remote).openSession({
				filePath: environmentEntityKey(remote, "/same/history.jsonl"),
			}),
		).toEqual({
			...minimal,
			sessionId: environmentEntityKey(remote, "same-id"),
			cwd: environmentEntityKey(remote, "/same"),
		});
	});
	it("preserves a missing remote daily space instead of manufacturing a directory identity", async () => {
		fixture.remote.getDailyDir.mockResolvedValueOnce(null);
		expect(await getExecutionApi(remote).getDailyDir()).toBeNull();
		expect(await getExecutionApi(LOCAL_ENVIRONMENT).getDailyDir()).toBe("/same/daily");
	});
	it("routes skill writes by session owner and scopes only the returned session identities", async () => {
		const sessionId = environmentEntityKey(remote, "same-id");
		const request = { sessionId, skillId: "same-skill", enabled: false };
		const result = await getExecutionApi(remote).setSkillEnabled(request);
		expect(result.pending).toEqual([environmentEntityKey(remote, "busy")]);
		expect(result.failed).toEqual([environmentEntityKey(remote, "other")]);
		expect(fixture.remote.setSkillEnabled).toHaveBeenCalledExactlyOnceWith({
			...request,
			sessionId: "same-id",
		});
		await expect(getExecutionApi(LOCAL_ENVIRONMENT).setSkillEnabled(request)).rejects.toThrow(
			"different execution",
		);
		expect(fixture.local.setSkillEnabled).not.toHaveBeenCalled();
	});

	it("子代理观察按所属环境切换，停止远端观察不改动本机", async () => {
		const id = environmentEntityKey(remote, "same-id");
		await getExecutionApi(id).setViewedSubagent({ sessionId: id });
		await getExecutionApi(id).setViewedSubagent({});
		expect(fixture.remote.setViewedSubagent.mock.calls).toEqual([[{ sessionId: "same-id" }], [{}]]);
		expect(fixture.local.setViewedSubagent).not.toHaveBeenCalled();
	});
	it("opens identical local/remote session IDs independently and sends only raw IDs to their owner", async () => {
		const local = await getExecutionApi(LOCAL_ENVIRONMENT).openSession({ filePath: "/same/history.jsonl" });
		const file = environmentEntityKey(remote, "/same/history.jsonl");
		const foreign = await getExecutionApi(file).openSession({ filePath: file });
		expect(local.sessionId).toBe("same-id");
		expect(foreign.sessionId).not.toBe(local.sessionId);
		await getExecutionApi(foreign.sessionId).prompt({ sessionId: foreign.sessionId, text: "remote" });
		await getExecutionApi(local.sessionId).prompt({ sessionId: local.sessionId, text: "local" });
		expect(fixture.remote.prompt).toHaveBeenCalledExactlyOnceWith({ sessionId: "same-id", text: "remote" });
		expect(fixture.local.prompt).toHaveBeenCalledExactlyOnceWith({ sessionId: "same-id", text: "local" });
		await expect(getExecutionApi(LOCAL_ENVIRONMENT).abort({ sessionId: foreign.sessionId })).rejects.toThrow(
			"different execution",
		);
		expect(fixture.local.abort).not.toHaveBeenCalled();
	});

	it("allows remote prompt during a recoverable history refresh and rejects it during required sync", async () => {
		const id = environmentEntityKey(remote, "same-id");
		const refresh = beginSessionBaseline(id, true);
		await getExecutionApi(id).prompt({ sessionId: id, text: "during refresh" });
		expect(resumeSessionBaseline(id, refresh)).toBe(true);
		beginSessionBaseline(id);
		await expect(
			getExecutionApi(id).prompt({ sessionId: id, text: "during initial sync" }),
		).rejects.toMatchObject({
			feedbackKey: "remote.synchronizing",
		});
		expect(fixture.remote.prompt).toHaveBeenCalledExactlyOnceWith({
			sessionId: "same-id",
			text: "during refresh",
		});
		clearSessionHistory(id);
	});

	it("routes goal actions and events to their session's environment even when IDs match", async () => {
		const id = environmentEntityKey(remote, "same-id");
		const foreign: SessionGoal = {
			id: "same-goal",
			status: "active",
			phase: "working",
			text: "Fix CI",
			elapsedMs: 2_000,
		};
		const local: SessionGoal = { ...foreign, text: "Local goal", runningSince: 100_000 };
		disposers.push(
			subscribeExecutionEnvironments((api) =>
				api.onEvent(({ sessionId, event }) => useTranscriptStore.getState().applyEvent(sessionId, event)),
			),
			registerEnvironment(remote),
		);
		await getExecutionApi(id).setSessionGoal({
			sessionId: id,
			action: "update",
			goalId: foreign.id,
			text: foreign.text,
		});
		await getExecutionApi("same-id").setSessionGoal({
			sessionId: "same-id",
			action: "start",
			text: local.text,
		});
		for (const cb of fixture.local.events)
			cb({ sessionId: "same-id", event: { type: "goal_update", goal: local } });
		for (const cb of fixture.remote.events)
			cb({ sessionId: "same-id", event: { type: "goal_update", goal: foreign } });
		expect(fixture.remote.setSessionGoal).toHaveBeenCalledExactlyOnceWith({
			sessionId: "same-id",
			action: "update",
			goalId: foreign.id,
			text: foreign.text,
		});
		expect(fixture.local.setSessionGoal).toHaveBeenCalledExactlyOnceWith({
			sessionId: "same-id",
			action: "start",
			text: local.text,
		});
		expect(useTranscriptStore.getState().bySession[id]?.goal).toEqual(foreign);
		expect(useTranscriptStore.getState().bySession["same-id"]?.goal).toEqual(local);
	});

	it.each([-3_600_000, 3_600_000])(
		"reanchors a running SSH goal with a desktop offset of %i ms",
		async (offset) => {
			const wire: SessionGoal = {
				id: "goal",
				text: "Check progress",
				status: "active",
				phase: "working",
				elapsedMs: 7_000,
				runningSince: 15_000_000,
			};
			const clientNow = (wire.runningSince ?? 0) + offset;
			const clock = vi.spyOn(Date, "now").mockReturnValue(clientNow);
			const api = getExecutionApi(remote);
			const sessionId = environmentEntityKey(remote, "same-id");
			const received = vi.fn();
			const off = api.onEvent(received);
			try {
				const [baseline, [summary]] = await Promise.all([
					fixture.remote.getSessionBaseline(),
					fixture.remote.getLoadedSessions(),
				]);
				if (!summary) throw new Error("Missing loaded session");
				fixture.remote.getSessionBaseline.mockResolvedValueOnce({ ...baseline, goal: wire });
				fixture.remote.getLoadedSessions.mockResolvedValueOnce([{ ...summary, goal: wire }]);
				const opened = await api.getSessionBaseline({ sessionId });
				const [loaded] = await api.getLoadedSessions();
				const expected = { ...wire, runningSince: clientNow };
				expect(opened.goal).toEqual(expected);
				expect(loaded?.goal).toEqual(expected);
				const emit = (goal: SessionGoal | null, sequence: number) => {
					for (const cb of fixture.remote.events)
						cb({ sessionId: "same-id", sequence, event: { type: "goal_update", goal } });
				};
				emit(wire, 1);
				expect(received).toHaveBeenLastCalledWith({
					sessionId,
					sequence: 1,
					event: { type: "goal_update", goal: expected },
				});
				clock.mockReturnValue(clientNow + 500);
				if (!opened.goal) throw new Error("Missing SSH goal");
				expect(goalElapsedMs(opened.goal)).toBe(7_500);
				const paused: SessionGoal = { ...wire, status: "paused", elapsedMs: 7_500, runningSince: undefined };
				emit(paused, 2);
				expect(received).toHaveBeenLastCalledWith({
					sessionId,
					sequence: 2,
					event: { type: "goal_update", goal: paused },
				});
				emit(null, 3);
				expect(received).toHaveBeenLastCalledWith({
					sessionId,
					sequence: 3,
					event: { type: "goal_update", goal: null },
				});
				expect(wire.runningSince).toBe(15_000_000);
			} finally {
				off();
				clock.mockRestore();
			}
		},
	);

	it("reconnects from the authoritative goal summary and history, without repeating a completion event", async () => {
		const id = environmentEntityKey(remote, "same-id");
		const goal: SessionGoal = {
			id: "goal-1",
			status: "active",
			phase: "working",
			text: "Fix CI",
			elapsedMs: 2_000,
		};
		const finished: SessionGoal = { ...goal, status: "completed", phase: undefined, elapsedMs: 4_000 };
		const history = messagesToUIMessages([{ role: "goal-completed", text: goal.text, timestamp: 500 }]);
		const baseline = await fixture.remote.getSessionBaseline();
		const [summary] = await fixture.remote.getLoadedSessions();
		if (!summary) throw new Error("Missing loaded session");
		fixture.remote.getSessionBaseline.mockResolvedValueOnce({ ...baseline, goal });
		await useSessionsStore.getState().openFromHistory(environmentEntityKey(remote, "/same/history.jsonl"));
		expect(useTranscriptStore.getState().bySession[id]?.goal).toEqual(goal);
		fixture.remote.getLoadedSessions.mockResolvedValueOnce([{ ...summary, goal: finished, sequence: 8 }]);
		fixture.remote.getSessionBaseline.mockResolvedValueOnce({
			...baseline,
			sequence: 9,
			transcript: { ...baseline.transcript, goal: finished, messages: history },
		});
		const generation = invalidateEnvironmentSessions(remote);
		const emit = (sequence: number, remoteGoal: SessionGoal) =>
			acceptSessionEvent(id, sequence, remoteGoal, () =>
				useTranscriptStore.getState().applyEvent(id, { type: "goal_update", goal: remoteGoal }),
			);
		emit(7, goal);
		await synchronizeEnvironmentSessions(remote, generation, () => {
			expect(useTranscriptStore.getState().bySession[id]?.goal).toEqual(finished);
		});
		emit(10, finished);
		const getTranscript = () => useTranscriptStore.getState().bySession[id];
		expect(getTranscript()?.goal).toEqual(finished);
		expect(getTranscript()?.messages).toEqual([
			{ kind: "system", id: "h0", text: "", timestamp: 500, goalCompleted: goal.text },
		]);
		emit(11, { ...goal, id: "goal-2" });
		emit(12, { ...finished, id: "goal-2" });
		emit(13, { ...finished, id: "goal-2" });
		expect(getTranscript()?.messages).toHaveLength(2);
		expect(getTranscript()?.messages[1]).toMatchObject({
			kind: "system",
			text: "",
			goalCompleted: goal.text,
		});
		expect(fixture.remote.setSessionGoal).not.toHaveBeenCalled();
	});

	it("merges interleaved source events into separate transcripts without a selected backend", () => {
		disposers.push(
			subscribeExecutionEnvironments((api) =>
				api.onEvent(({ sessionId, event }) => {
					useTranscriptStore.getState().applyEvent(sessionId, event);
				}),
			),
		);
		disposers.push(registerEnvironment(remote));
		for (const cb of fixture.local.events) cb({ sessionId: "same-id", event: { type: "agent_start" } });
		for (const cb of fixture.remote.events) cb({ sessionId: "same-id", event: { type: "agent_start" } });
		for (const cb of fixture.local.events) cb({ sessionId: "same-id", event: { type: "agent_settled" } });
		const entries = useTranscriptStore.getState().bySession;
		expect(entries["same-id"]?.agentActive).toBe(false);
		expect(entries[environmentEntityKey(remote, "same-id")]?.agentActive).toBe(true);
	});

	it("promotes the captured remote draft and leaves local input untouched", async () => {
		useDraftStore.getState().updateDraft(NEW_SESSION_DRAFT_KEY, (entry) => ({
			...entry,
			document: composerDocumentFromText("local input"),
		}));
		useSessionsStore.getState().activateNewSessionDraftForCwd("/same", remote);
		const key = newSessionDraftKey(remote, "/same");
		useDraftStore
			.getState()
			.updateDraft(key, (entry) => ({ ...entry, document: composerDocumentFromText("remote input") }));
		const sessionId = await useSessionsStore.getState().createSession();
		expect(sessionId).toBe(environmentEntityKey(remote, "same-id"));
		expect(fixture.local.createSession).not.toHaveBeenCalled();
		expect(fixture.remote.createSession).toHaveBeenCalledWith({
			options: { cwd: "/same", thinkingLevel: "medium" },
		});
		expect(useDraftStore.getState().bySession[NEW_SESSION_DRAFT_KEY]?.document).toEqual(
			composerDocumentFromText("local input"),
		);
		expect(useDraftStore.getState().bySession[sessionId as string]?.document).toEqual(
			composerDocumentFromText("remote input"),
		);
		expect(useDraftStore.getState().bySession[key]).toBeUndefined();
	});

	it("changes ownership generation instead of reusing an in-flight draft after changing environments", () => {
		useSessionsStore.getState().activateNewSessionDraftForCwd("/same");
		const previous = useSessionsStore.getState().newSessionDraft?.generation;
		useSessionsStore.getState().setDraftCwd("/same", remote);
		expect(useSessionsStore.getState().newSessionDraft?.generation).not.toBe(previous);
		expect(useSessionsStore.getState().newSessionDraft?.environment).toEqual(remote);
	});

	it("never restores a persisted remote fullAccess preference when reopening a session", async () => {
		const sessionId = environmentEntityKey(remote, "same-id");
		const result = await useSessionsStore
			.getState()
			.openFromHistory(environmentEntityKey(remote, "/same/history.jsonl"));
		expect(result.ok).toBe(true);
		expect(useSessionsStore.getState().permissionModes[sessionId]).toBeUndefined();
		expect(fixture.remote.setPermissionMode).not.toHaveBeenCalled();
		expect(fixture.remote.getSessionBaseline).toHaveBeenCalledExactlyOnceWith({
			sessionId: "same-id",
			imageMode: "references",
			historyTurns: 4,
		});
		expect(fixture.remote.markSessionHistoryReady).toHaveBeenCalledExactlyOnceWith({
			sessionId: "same-id",
			hydrationToken: "open-token",
		});
	});

	it("installs a remote baseline and its later increments without replacing the selected local transcript", async () => {
		const raw = await fixture.remote.getSessionBaseline();
		fixture.remote.getSessionBaseline.mockClear();
		let release!: (value: unknown) => void;
		fixture.remote.getSessionBaseline.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					release = resolve;
				}) as never,
		);
		const id = environmentEntityKey(remote, "same-id");
		const opened = useSessionsStore
			.getState()
			.openFromHistory(environmentEntityKey(remote, "/same/history.jsonl"));
		await vi.waitFor(() => expect(fixture.remote.getSessionBaseline).toHaveBeenCalled());
		useTranscriptStore.setState((state) => ({
			bySession: {
				...state.bySession,
				local: { ...emptyTranscript(), pendingPermissions: [], pendingDialogs: [] },
			},
		}));
		useSessionsStore.getState().switchSession("local");
		const local = useTranscriptStore.getState().bySession.local;
		let projected = reduceEvent(emptyTranscript(), { type: "agent_start" } as never);
		projected = reduceEvent(projected, {
			type: "message_update",
			assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "first" },
		} as never);
		acceptSessionEvent(id, 3, {}, () =>
			useTranscriptStore.getState().applyEvent(id, {
				type: "message_update",
				assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: " second" },
			} as never),
		);
		release({ ...raw, sequence: 2, transcript: projected });
		await opened;
		expect(useTranscriptStore.getState().bySession[id]?.streaming?.text).toBe("first second");
		expect(useTranscriptStore.getState().bySession.local).toBe(local);
		expect(useSessionsStore.getState().activeSessionId).toBe("local");
	});

	it.each([
		{ active: false, sameInstance: true },
		{ active: true, sameInstance: true },
		{ active: true, sameInstance: false },
	])(
		"remote reconnect drops an old page after summary release (active=$active, same instance=$sameInstance)",
		async ({ active, sameInstance }) => {
			const raw = await fixture.remote.getSessionBaseline(),
				id = environmentEntityKey(remote, "same-id"),
				oldHistory = {
					generation: "old-page",
					sourceVersion: "version",
					hydrationToken: raw.hydrationToken,
					hasOlder: true,
					cursor: "opaque-old",
					pageEntries: 2,
					pageTurns: 1,
				};
			const tail = {
				kind: "user" as const,
				id: "tail",
				entryId: "tail-entry",
				text: "Retained tail",
				images: [],
				timestamp: 1,
			};
			fixture.remote.getSessionBaseline.mockResolvedValueOnce({
				...raw,
				transcript: { ...emptyTranscript(), messages: [tail], history: oldHistory },
			});
			await useSessionsStore.getState().openFromHistory(environmentEntityKey(remote, "/same/history.jsonl"));
			if (!active) await useSessionsStore.getState().openFromHistory("/same/history.jsonl");
			const local = useTranscriptStore.getState().bySession["same-id"];
			let release!: (value: unknown) => void;
			fixture.remote.getSessionHistoryPage.mockImplementationOnce(
				() =>
					new Promise((resolve) => {
						release = resolve;
					}),
			);
			const pending = loadOlderHistory(id);
			await vi.waitFor(() => expect(fixture.remote.getSessionHistoryPage).toHaveBeenCalled());
			if (active) {
				let projected = reduceEvent(emptyTranscript(), { type: "agent_start" });
				projected = reduceEvent(projected, {
					type: "message_update",
					assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "Recovered activity" },
				} as never);
				fixture.remote.getSessionBaseline.mockImplementationOnce(async () => {
					acceptSessionEvent(id, 3, {}, () =>
						useTranscriptStore.getState().applyEvent(id, {
							type: "message_update",
							assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: " + subsequent event" },
						} as never),
					);
					return {
						...raw,
						sequence: 2,
						hydrationToken: sameInstance ? raw.hydrationToken : "new-runtime-open",
						transcript: {
							...projected,
							messages: [tail],
							history: {
								...oldHistory,
								hydrationToken: sameInstance ? raw.hydrationToken : "new-runtime-open",
								generation: "fresh-page",
								cursor: "opaque-new",
							},
						},
					};
				});
			}
			const generation = invalidateEnvironmentSessions(remote);
			await synchronizeEnvironmentSessions(remote, generation);
			const before = useTranscriptStore.getState().bySession[id];
			release({
				history: { ...oldHistory, hasOlder: false, cursor: undefined },
				messages: [{ ...tail, id: "stale-old-page", text: "Must not be installed" }],
			});
			await pending;
			const after = useTranscriptStore.getState().bySession[id];
			expect(after?.messages.map((message) => message.id)).toEqual(["tail"]);
			expect(after).toBe(before);
			expect(after?.historyFetch?.error).toBeUndefined();
			if (active) {
				expect(after?.streaming?.text).toBe("Recovered activity + subsequent event");
				expect(after?.history?.generation).toBe("fresh-page");
			} else expect(useTranscriptStore.getState().bySession["same-id"]).toBe(local);
			expect(fixture.remote.markSessionHistoryReady).toHaveBeenCalledTimes(active && !sameInstance ? 2 : 1);
		},
	);
	it("opens a live child on SSH even after progress updates its history card", async () => {
		const api = getExecutionApi(remote);
		const parent = await api.openSession({ filePath: environmentEntityKey(remote, "/same/history.jsonl") });
		useSessionsStore.setState({ sessions: [parent], activeSessionId: parent.sessionId });
		fixture.remote.openSession.mockClear();
		const childFile = "/agent/sessions-subagents/project/child.jsonl";
		const scopedFile = environmentEntityKey(remote, childFile);
		const child = { ...parent, cwd: "/same", sessionId: "child", sessionFile: childFile, readOnly: true };
		const run = { shortId: "A1", parentSessionId: "same-id", agent: "scout", status: "running" as const };
		useTranscriptStore.setState({
			bySession: {
				[parent.sessionId]: {
					...emptyTranscript(),
					pendingPermissions: [],
					pendingDialogs: [],
					messages: [
						{
							kind: "subagent",
							id: "card",
							timestamp: 1,
							runs: [{ ...run, key: "A1", sessionFile: scopedFile }],
						},
					],
				},
			},
		});
		disposers.push(
			api.onEvent(({ sessionId, event }) => useTranscriptStore.getState().applyEvent(sessionId, event)),
		);
		const rawRun = { ...run, sessionFile: childFile };
		for (const cb of fixture.remote.events)
			cb({ sessionId: "same-id", event: { type: "subagent_update", runs: [rawRun] } });
		const transcript = useTranscriptStore.getState().bySession[parent.sessionId];
		const card = transcript?.messages[0];
		if (card?.kind !== "subagent" || !card.runs[0]?.sessionFile) throw new Error("Missing child card");
		const baseline = await fixture.remote.getSessionBaseline();
		fixture.remote.getSessionBaseline.mockResolvedValueOnce({ ...baseline, meta: child });
		fixture.remote.openSession.mockResolvedValueOnce(child);
		const result = await useSessionsStore.getState().openSubagentSession(card.runs[0].sessionFile);
		expect(result).toMatchObject({
			ok: true,
			latest: true,
			meta: { sessionFile: scopedFile, readOnly: true },
		});
		expect(fixture.remote.verifySessionCatalog).toHaveBeenCalledExactlyOnceWith({
			references: [{ sessionFile: childFile }],
		});
		expect(fixture.remote.openSession).toHaveBeenCalledExactlyOnceWith({ filePath: childFile });
		expect(fixture.local.openSession).not.toHaveBeenCalled();
		expect(transcript?.subagents).toEqual([{ ...run, sessionFile: scopedFile }]);
		expect(rawRun.sessionFile).toBe(childFile);
	});

	it.each(["reconnected panel", "history page"])("opens a child from the SSH %s", async (source) => {
		const api = getExecutionApi(remote);
		const [summary] = await fixture.remote.getLoadedSessions();
		if (!summary) throw new Error("Missing loaded parent");
		const parentId = environmentEntityKey(remote, summary.meta.sessionId);
		const childFile = "/agent/sessions-subagents/project/child.jsonl";
		const run = {
			shortId: "A1",
			parentSessionId: "same-id",
			agent: "scout",
			status: "running" as const,
			sessionFile: childFile,
		};
		let file: string | undefined;
		if (source === "reconnected panel") {
			fixture.remote.getLoadedSessions.mockResolvedValueOnce([{ ...summary, subagents: [run] }]);
			const generation = invalidateEnvironmentSessions(remote);
			await synchronizeEnvironmentSessions(remote, generation);
			file = useTranscriptStore.getState().bySession[parentId]?.subagents?.[0]?.sessionFile;
		} else {
			fixture.remote.getSessionHistoryPage.mockResolvedValueOnce({
				messages: [
					{ kind: "subagent", id: "card", timestamp: 1, runs: [{ ...run, key: "A1", status: "done" }] },
				],
			});
			const page = await api.getSessionHistoryPage({ sessionId: parentId, cursor: "previous-page" });
			const card = page.messages[0];
			file = card?.kind === "subagent" ? card.runs[0]?.sessionFile : undefined;
		}
		if (!file) throw new Error("Missing child navigation target");
		const child = { ...summary.meta, sessionId: "child", sessionFile: childFile, readOnly: true };
		const baseline = await fixture.remote.getSessionBaseline();
		fixture.remote.getSessionBaseline.mockResolvedValueOnce({ ...baseline, meta: child });
		fixture.remote.openSession.mockResolvedValueOnce(child);
		const result = await useSessionsStore.getState().openSubagentSession(file);
		expect(result).toMatchObject({
			ok: true,
			meta: { sessionId: environmentEntityKey(remote, "child"), readOnly: true },
		});
		expect(fixture.remote.openSession).toHaveBeenCalledExactlyOnceWith({ filePath: childFile });
		expect(fixture.local.openSession).not.toHaveBeenCalled();
	});

	it("keeps nested subagent navigation scoped but preserves arbitrary tool content", async () => {
		let received: unknown;
		const off = getExecutionApi(remote).onEvent((event) => {
			received = event;
		});
		disposers.push(off);
		const payload = {
			sessionId: "same-id",
			event: {
				type: "tool_execution_end",
				toolName: "subagent",
				toolCallId: "t",
				isError: false,
				result: {
					content: [{ type: "text", text: "/literal/tool-output" }],
					details: {
						cwd: "/literal/cwd",
						results: [{ agent: "reviewer", sessionFile: "/same/child.jsonl" }],
					},
				},
			},
		};
		for (const cb of fixture.remote.events) cb(payload);
		expect(received).toMatchObject({
			sessionId: environmentEntityKey(remote, "same-id"),
			event: {
				result: {
					content: payload.event.result.content,
					details: {
						cwd: "/literal/cwd",
						results: [{ sessionFile: environmentEntityKey(remote, "/same/child.jsonl") }],
					},
				},
			},
		});
		expect(payload.event.result.details.results[0]?.sessionFile).toBe("/same/child.jsonl");
		fixture.remote.getSessionMessages.mockResolvedValue([
			{ role: "subagent", runs: [{ agent: "reviewer", sessionFile: "/same/child.jsonl" }], timestamp: 1 },
		]);
		const history = await getExecutionApi(remote).getSessionMessages({
			sessionId: environmentEntityKey(remote, "same-id"),
		});
		expect(history[0]).toMatchObject({
			runs: [{ sessionFile: environmentEntityKey(remote, "/same/child.jsonl") }],
		});
	});

	it("routes a delayed approval by the original request identity", async () => {
		let requestId = "";
		disposers.push(
			getExecutionApi(remote).onPermissionRequest((request) => {
				requestId = request.id;
			}),
		);
		for (const cb of fixture.remote.permissions)
			cb({ id: "request", sessionId: "same-id", title: "approve", message: "command", kind: "command" });
		await getExecutionApi(requestId).respondPermission({ requestId, answer: "allow" });
		expect(fixture.remote.respondPermission).toHaveBeenCalledExactlyOnceWith({
			requestId: "request",
			answer: "allow",
		});
		expect(fixture.local.respondPermission).not.toHaveBeenCalled();
	});

	it("escapes reserved-prefix local values so even adversarial identical strings cannot collide", () => {
		const remoteKey = environmentEntityKey(remote, "same-id");
		const escapedLocal = environmentEntityKey(LOCAL_ENVIRONMENT, remoteKey);
		expect(escapedLocal).not.toBe(remoteKey);
		expect(environmentEntityRef(escapedLocal)).toEqual({ environment: LOCAL_ENVIRONMENT, id: remoteKey });
	});
});

it("project switching inherits a model template only within its original environment", async () => {
	const local = {
		...(await getExecutionApi(LOCAL_ENVIRONMENT).openSession({ filePath: "/same/history.jsonl" })),
		model: { provider: "local", modelId: "l" },
	};
	const foreign = {
		...(await getExecutionApi(remote).openSession({
			filePath: environmentEntityKey(remote, "/same/history.jsonl"),
		})),
		model: { provider: "remote", modelId: "r" },
	};
	const store = useSessionsStore.getState();
	useSessionsStore.setState({
		sessions: [local, foreign],
		activeSessionId: foreign.sessionId,
		newSessionDraft: null,
		modelPreferencesByEnvironment: {
			[environmentKey(remote)]: { lastUsedModel: foreign.model, lastUsedThinkingLevel: "high" },
		},
	});
	store.activateNewSessionDraftForCwd("/same");
	expect(useSessionsStore.getState().newSessionDraft).toMatchObject({
		environment: LOCAL_ENVIRONMENT,
		model: null,
		modelResolved: false,
	});
	useSessionsStore.setState({
		activeSessionId: local.sessionId,
		newSessionDraft: null,
		modelPreferencesByEnvironment: {
			[environmentKey(LOCAL_ENVIRONMENT)]: { lastUsedModel: local.model, lastUsedThinkingLevel: "low" },
		},
	});
	store.activateNewSessionDraftForCwd(environmentEntityKey(remote, "/same"));
	expect(useSessionsStore.getState().newSessionDraft).toMatchObject({
		environment: remote,
		model: null,
		modelResolved: false,
	});
	useSessionsStore.setState({ activeSessionId: local.sessionId, newSessionDraft: null });
	store.activateNewSessionDraftForCwd("/other-local");
	expect(useSessionsStore.getState().newSessionDraft).toMatchObject({
		environment: LOCAL_ENVIRONMENT,
		model: local.model,
		modelResolved: true,
	});
});

it("keeps a constructing dialog source in its original environment before a session exists", async () => {
	disposers.push(registerEnvironment(remote));
	fixture.remote.getPendingInteractions.mockResolvedValueOnce({
		revision: 1,
		permissions: [],
		trust: [],
		dialogs: [
			{
				id: "startup-dialog",
				sessionId: "initializing",
				cwd: "/same",
				title: "Startup",
				kind: "input",
				requestedAt: 1,
			},
		],
	});
	const snapshot = await getExecutionApi(remote).getPendingInteractions();
	expect(snapshot.dialogs[0]).toMatchObject({
		id: environmentEntityKey(remote, "startup-dialog"),
		sessionId: environmentEntityKey(remote, "initializing"),
		cwd: environmentEntityKey(remote, "/same"),
	});
	expect(
		useSessionsStore
			.getState()
			.sessions.some((item) => item.sessionId === environmentEntityKey(remote, "initializing")),
	).toBe(false);
});

it("preserves permission requestedAt through remote events and pending snapshots", async () => {
	let received: unknown;
	const off = getExecutionApi(remote).onPermissionRequest((request) => {
		received = request;
	});
	disposers.push(off);
	for (const callback of fixture.remote.permissions)
		callback({
			id: "req",
			sessionId: "same-id",
			title: "approve",
			message: "command",
			kind: "command",
			requestedAt: 1234,
		});
	expect(received).toMatchObject({
		id: environmentEntityKey(remote, "req"),
		sessionId: environmentEntityKey(remote, "same-id"),
		requestedAt: 1234,
	});
	fixture.remote.getPendingInteractions.mockResolvedValueOnce({
		revision: 2,
		permissions: [
			{
				id: "req",
				sessionId: "same-id",
				title: "approve",
				message: "command",
				kind: "command",
				requestedAt: 5678,
			},
		],
		dialogs: [],
		trust: [],
	});
	const snapshot = await getExecutionApi(remote).getPendingInteractions();
	expect(snapshot.permissions[0]?.requestedAt).toBe(5678);
	expect(snapshot.permissions[0]?.id).toBe(environmentEntityKey(remote, "req"));
});
