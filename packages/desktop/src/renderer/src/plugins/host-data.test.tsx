// @vitest-environment happy-dom

import { resolve } from "node:path";
import {
	type EnvironmentRef,
	emptyTranscript,
	environmentEntityKey,
	type SessionBaseline,
	type SessionEvent,
	type SessionEventEnvelope,
	type SessionMeta,
	type SessionStats,
	type UiPluginInfo,
	type UiPluginsEventPayload,
} from "@percho/shared";
import { act, type ComponentType } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { registerEnvironment, setEnvironmentAttached } from "../environment-registry";
import { useI18nStore } from "../i18n";
import {
	beginSessionBaseline,
	finishSessionBaseline,
	forgetSessionBoundary,
} from "../stores/session-event-boundary";
import { clearSessionHistory } from "../stores/session-history";
import {
	invalidateEnvironmentSessions,
	synchronizeEnvironmentSessions,
	useSessionsStore,
} from "../stores/sessions";
import { type SessionUsageResult, useHostData } from "./host-data";
import { initUiPlugins } from "./loader";
import { PluginNameContext } from "./plugin-state";
import { useUiPluginRegistry } from "./registry";

vi.mock("electron", () => ({ app: { isPackaged: false } }));

const sshA = { kind: "ssh", connectionId: "a", environmentId: "host-a" } as const;
const sshB = { kind: "ssh", connectionId: "b", environmentId: "host-b" } as const;
const localId = "session";
const remoteA = environmentEntityKey(sshA, localId);
const remoteB = environmentEntityKey(sshB, localId);
const zero = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, cost: 0 };

function route() {
	const getStats = vi.fn<(input: { sessionId: string }) => Promise<SessionStats>>().mockResolvedValue(zero);
	const listeners = new Set<(payload: SessionEventEnvelope) => void>();
	return {
		getStats,
		getLoadedSessions: vi.fn(async () => []),
		getPendingInteractions: vi.fn(async () => ({ revision: 0, permissions: [], dialogs: [], trust: [] })),
		setViewedSubagent: vi.fn(async () => {}),
		verifySessionCatalog: vi.fn(),
		openSession: vi.fn(),
		getSessionBaseline: vi.fn(),
		markSessionHistoryReady: vi.fn(async () => {}),
		listeners,
		onEvent: (fn: typeof listeners extends Set<infer F> ? F : never) => {
			listeners.add(fn);
			return () => listeners.delete(fn);
		},
		emit: (event: SessionEvent, sessionId = localId, sequence?: number) => {
			for (const fn of [...listeners]) fn({ sessionId, event, sequence });
		},
	};
}

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((finish) => {
		resolve = finish;
	});
	return { promise, resolve };
}

function meta(sessionId: string, active = true): SessionMeta {
	return { sessionId, active, cwd: "/fixture", name: "Fixture", createdAt: 0, messageCount: 0 };
}

let root: Root;
let host: HTMLDivElement;
let local: ReturnType<typeof route>;
let a: ReturnType<typeof route>;
let b: ReturnType<typeof route>;
let attached: Array<() => void>;
let observed: Record<string, SessionUsageResult[]>;
const fixturePlugins = ["usage", "second", "session-usage", "constructor"];

function registerFixturePlugin(name: string) {
	useUiPluginRegistry
		.getState()
		.applyPlugin({ name, perchoUi: 1, version: "0.0.0", main: "index.ts" }, {}, []);
}
const results = (name = "usage") => observed[name] ?? [];
const latest = (name?: string) => results(name).at(-1);

function Probe({ name }: { name: string }) {
	const usage = useHostData("sessionUsage");
	observed[name] ??= [];
	observed[name].push(usage);
	return null;
}

function render(...names: Array<string | null>) {
	return act(async () =>
		root.render(
			names.map((name) => (
				<PluginNameContext.Provider key={name ?? "outside"} value={name}>
					<Probe name={name ?? "outside"} />
				</PluginNameContext.Provider>
			)),
		),
	);
}

beforeEach(() => {
	(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
	local = route();
	a = route();
	b = route();
	for (const name of fixturePlugins) registerFixturePlugin(name);
	window.pi = {
		forEnvironment: (ref: EnvironmentRef) =>
			ref.kind === "local" ? local : ref.connectionId === "a" ? a : b,
	} as unknown as Window["pi"];
	useSessionsStore.setState({
		activeSessionId: null,
		sessions: [meta(localId), meta(remoteA), meta(remoteB)],
	});
	attached = [registerEnvironment(sshA), registerEnvironment(sshB)];
	observed = Object.create(null);
	host = document.createElement("div");
	root = createRoot(host);
});

afterEach(() => {
	act(() => root.unmount());
	for (const off of attached) off();
	useSessionsStore.setState({ activeSessionId: null, sessions: [] });
	clearSessionHistory(remoteA);
	for (const name of fixturePlugins) useUiPluginRegistry.getState().removePlugin(name);
});

it("shares a single current-session read across plugins, preserving real zero and gating callers outside a plugin", async () => {
	useSessionsStore.setState({ activeSessionId: localId });
	await render("usage", "second", null);
	expect(results()[0]).toEqual({ status: "loading" });
	expect(latest()).toEqual({ status: "ready", data: zero, updatedAt: expect.any(Number) });
	expect(latest("second")).toEqual(latest());
	expect(latest("outside")).toEqual({ status: "unavailable" });
	expect(local.getStats).toHaveBeenCalledExactlyOnceWith({ sessionId: localId });
	await render(null);
	expect(local.listeners.size).toBe(0);
	local.emit({ type: "agent_settled", aborted: false });
	expect(local.getStats).toHaveBeenCalledTimes(1);
});

const settled = { type: "agent_settled", aborted: false } satisfies SessionEvent;
function compacted(reason: "manual" | "threshold"): SessionEvent {
	return {
		type: "compaction_end",
		reason,
		aborted: false,
		willRetry: false,
		result: { summary: "Synthetic compaction", firstKeptEntryId: "kept", tokensBefore: 4 },
	};
}

it("refreshes only at run settlement and successful standalone compaction, once for both subscribers", async () => {
	useSessionsStore.setState({ activeSessionId: localId });
	await render("usage", "second");
	const initial = latest();
	await act(async () => {
		for (let count = 0; count < 20; count++) local.emit({ type: "queue_update", steering: [], followUp: [] });
		local.emit(compacted("threshold"));
		local.emit({ type: "agent_end", messages: [], willRetry: false });
		local.emit(settled, "other-session");
		a.emit(settled);
	});
	expect(local.getStats).toHaveBeenCalledTimes(1);
	expect(latest()).toBe(initial);

	const next = deferred<SessionStats>();
	local.getStats.mockReturnValueOnce(next.promise);
	await act(async () => local.emit(settled));
	expect(local.getStats).toHaveBeenCalledTimes(2);
	expect(latest()).toEqual({ ...initial, refreshing: true });
	await act(async () => next.resolve({ ...zero, inputTokens: 12 }));
	expect(latest()).toMatchObject({ status: "ready", data: { inputTokens: 12 } });
	expect(latest("second")).toEqual(latest());

	local.getStats.mockResolvedValueOnce({ ...zero, inputTokens: 14, cacheReadTokens: 2 });
	await act(async () => local.emit(compacted("manual")));
	expect(local.getStats).toHaveBeenCalledTimes(3);
	expect(latest()).toMatchObject({ status: "ready", data: { inputTokens: 14, cacheReadTokens: 2 } });

	local.getStats.mockRejectedValueOnce(new Error("test fixture failure"));
	await act(async () => local.emit(settled));
	expect(latest()).toEqual({ status: "error" });
});

it("binds same-ID SSH sessions to their own routes and never restores data after switching to a draft", async () => {
	const firstA = deferred<SessionStats>();
	a.getStats.mockReturnValueOnce(firstA.promise);
	b.getStats.mockResolvedValue({ inputTokens: 20, outputTokens: 3, cost: 0.5 });
	useSessionsStore.setState({ activeSessionId: remoteA });
	await render("usage");
	expect(latest()).toEqual({ status: "loading" });

	await act(async () => useSessionsStore.setState({ activeSessionId: remoteB }));
	expect(latest()).toMatchObject({
		status: "ready",
		data: {
			inputTokens: 20,
			outputTokens: 3,
			cacheReadTokens: null,
			cacheWriteTokens: null,
			cost: 0.5,
		},
	});
	await act(async () => firstA.resolve({ ...zero, inputTokens: 10 }));
	expect(latest()).toMatchObject({ status: "ready", data: { inputTokens: 20 } });

	const beforeSwitch = results().length;
	await act(async () => useSessionsStore.setState({ activeSessionId: remoteA }));
	expect(results()[beforeSwitch]).toEqual({ status: "loading" });
	expect(latest()).toMatchObject({ status: "ready", data: { inputTokens: 0 } });
	await act(async () => useSessionsStore.setState({ activeSessionId: null }));
	expect(latest()).toEqual({ status: "unavailable" });
	expect(a.getStats).toHaveBeenCalledTimes(2);
	expect(b.getStats).toHaveBeenCalledExactlyOnceWith({ sessionId: localId });
	expect(local.getStats).not.toHaveBeenCalled();
});

it("shows unavailable on disconnect and fences late results from an old attachment of the same session", async () => {
	const old = deferred<SessionStats>();
	a.getStats.mockReturnValueOnce(old.promise).mockResolvedValueOnce({ ...zero, inputTokens: 21 });
	useSessionsStore.setState({ activeSessionId: remoteA });
	await render("usage");

	await act(async () => setEnvironmentAttached(sshA, false));
	expect(latest()).toEqual({ status: "unavailable" });
	await act(async () => setEnvironmentAttached(sshA, true));
	expect(latest()).toMatchObject({ status: "ready", data: { inputTokens: 21 } });
	await act(async () => old.resolve({ ...zero, inputTokens: 8 }));
	expect(latest()).toMatchObject({ status: "ready", data: { inputTokens: 21 } });
	expect(a.getStats).toHaveBeenCalledTimes(2);
	expect(local.getStats).not.toHaveBeenCalled();
});

it("does not query a cached session and fences the previous load after reopening the same ID", async () => {
	useSessionsStore.setState({ activeSessionId: remoteA, sessions: [meta(remoteA, false)] });
	await render("usage");
	expect(latest()).toEqual({ status: "unavailable" });
	expect(a.getStats).not.toHaveBeenCalled();

	const old = deferred<SessionStats>();
	a.getStats.mockReturnValueOnce(old.promise).mockResolvedValueOnce({ ...zero, outputTokens: 12 });
	await act(async () => useSessionsStore.setState({ sessions: [meta(remoteA)] }));
	expect(latest()).toEqual({ status: "loading" });
	await act(async () => {
		clearSessionHistory(remoteA);
		useSessionsStore.setState({ sessions: [meta(remoteA)] });
		const token = beginSessionBaseline(remoteA);
		finishSessionBaseline(remoteA, token, 0, () => {});
	});
	expect(latest()).toMatchObject({ status: "ready", data: { outputTokens: 12 } });
	await act(async () => old.resolve({ ...zero, outputTokens: 2 }));
	expect(latest()).toMatchObject({ status: "ready", data: { outputTokens: 12 } });
});

it("resets usage and event sequence when a selected session is reopened in place after GC", async () => {
	const first = beginSessionBaseline(remoteA);
	finishSessionBaseline(remoteA, first, 0, () => {});
	useSessionsStore.setState({ activeSessionId: remoteA });
	a.getStats.mockResolvedValueOnce({ ...zero, inputTokens: 61 });
	await render("usage");
	const old = deferred<SessionStats>();
	a.getStats.mockReturnValueOnce(old.promise);
	await act(async () => a.emit(settled, localId, 62));
	expect(latest()).toMatchObject({ status: "ready", data: { inputTokens: 61 }, refreshing: true });

	// GC's focus race forgets the event boundary before opening the same ID, without clearing history.
	await act(async () => forgetSessionBoundary(remoteA));
	expect(latest()).toEqual({ status: "loading" });
	expect(a.getStats).toHaveBeenCalledTimes(2);
	await act(async () => old.resolve({ ...zero, inputTokens: 63 }));
	expect(latest()).toEqual({ status: "loading" });

	a.getStats.mockResolvedValueOnce({ ...zero, inputTokens: 70 });
	let reopened!: number;
	await act(async () => {
		reopened = beginSessionBaseline(remoteA);
	});
	await act(async () => finishSessionBaseline(remoteA, reopened, 1, () => {}));
	expect(latest()).toMatchObject({ status: "ready", data: { inputTokens: 70 } });
	expect(a.getStats).toHaveBeenCalledTimes(3);

	a.getStats.mockResolvedValueOnce({ ...zero, inputTokens: 71 });
	await act(async () => a.emit(settled, localId, 2));
	expect(latest()).toMatchObject({ status: "ready", data: { inputTokens: 71 } });
	expect(a.getStats).toHaveBeenCalledTimes(4);
});

it("queries once when the real SSH recovery reopens the cached active session and loads its history", async () => {
	const initial = deferred<SessionStats>();
	const file = "/fixture/chat.jsonl";
	const cached = { ...meta(remoteA), sessionFile: environmentEntityKey(sshA, file) };
	const restored = { ...meta(localId), sessionFile: file };
	const historyRequested = deferred<void>();
	const historyLoaded = deferred<SessionBaseline>();
	const reopenedStats = deferred<SessionStats>();
	a.getStats.mockReturnValueOnce(initial.promise).mockReturnValue(reopenedStats.promise);
	a.verifySessionCatalog.mockResolvedValue([
		{ reference: { sessionFile: file }, status: "present", meta: restored },
	]);
	a.openSession.mockResolvedValue(restored);
	a.getSessionBaseline.mockImplementation(() => {
		historyRequested.resolve();
		return historyLoaded.promise;
	});
	useSessionsStore.setState({ activeSessionId: remoteA, sessions: [cached] });
	await render("usage");
	expect(a.getStats).toHaveBeenCalledTimes(1);

	let recoveryGeneration!: number;
	await act(async () => {
		recoveryGeneration = invalidateEnvironmentSessions(sshA, "offline");
	});
	expect(latest()).toEqual({ status: "unavailable" });
	let recovering!: Promise<void>;
	await act(async () => {
		recovering = synchronizeEnvironmentSessions(sshA, recoveryGeneration);
		await Promise.race([recovering, historyRequested.promise]);
	});
	expect(a.openSession).toHaveBeenCalledExactlyOnceWith({ filePath: file });
	expect(a.getSessionBaseline).toHaveBeenCalledTimes(1);
	expect(a.getStats).toHaveBeenCalledTimes(2);
	await act(async () => {
		historyLoaded.resolve({
			sequence: 1,
			meta: restored,
			permissionMode: "default",
			transcript: emptyTranscript(),
			hydrationToken: "reopened",
		});
		await recovering;
		reopenedStats.resolve({ ...zero, inputTokens: 42 });
		initial.resolve({ ...zero, inputTokens: 9 });
	});
	expect(latest()).toMatchObject({ status: "ready", data: { inputTokens: 42 } });
	expect(a.getStats).toHaveBeenCalledTimes(2);
});

it("stops a disabled plugin's usage before a delayed config reload or component unmount", async () => {
	let onPluginEvent!: (event: UiPluginsEventPayload) => void;
	const list = deferred<UiPluginInfo[]>();
	window.pi = {
		...window.pi,
		onUiPluginsEvent: (callback) => {
			onPluginEvent = callback;
			return () => {};
		},
		uiPluginsGetConfig: async () => ({ plugins: {}, assignments: {} }),
		uiPluginsList: vi
			.fn<() => Promise<UiPluginInfo[]>>()
			.mockResolvedValueOnce([])
			.mockReturnValue(list.promise),
	};
	await initUiPlugins();
	const pending = deferred<SessionStats>();
	local.getStats.mockReturnValueOnce(pending.promise);
	useSessionsStore.setState({ activeSessionId: localId });
	const name = "constructor"; // Valid plugin names need not be absent from Object.prototype.
	await render(name);
	expect(latest(name)).toEqual({ status: "loading" });

	await act(async () => {
		onPluginEvent({ kind: "config", deactivated: name });
		pending.resolve({ ...zero, inputTokens: 81 });
		local.emit(settled);
	});
	expect(latest(name)).toEqual({ status: "unavailable" });
	expect(local.getStats).toHaveBeenCalledTimes(1);
	expect(local.listeners.size).toBe(0);
	list.resolve([]);
	await initUiPlugins();
	await act(async () => registerFixturePlugin(name));
	expect(latest(name)).toEqual({ status: "unavailable" });
	expect(local.getStats).toHaveBeenCalledTimes(1);
	await render(null);
	local.getStats.mockResolvedValueOnce({ ...zero, inputTokens: 82 });
	await render(name);
	expect(latest(name)).toMatchObject({ status: "ready", data: { inputTokens: 82 } });
});

it("collapses completions during an in-flight read into one follow-up and never presents its superseded numbers", async () => {
	const old = deferred<SessionStats>();
	local.getStats.mockReturnValueOnce(old.promise).mockResolvedValueOnce({ ...zero, inputTokens: 30 });
	useSessionsStore.setState({ activeSessionId: localId });
	await render("usage");
	await act(async () => {
		local.emit(settled);
		local.emit(compacted("manual"));
	});
	expect(local.getStats).toHaveBeenCalledTimes(1);
	await act(async () => old.resolve({ ...zero, inputTokens: 10 }));
	expect(local.getStats).toHaveBeenCalledTimes(2);
	expect(
		results()
			.filter((result) => result.status === "ready")
			.map((result) => result.data.inputTokens),
	).toEqual([30]);
});

it("builds the bundled example and displays real and unknown totals through the public plugin hook", async () => {
	const { buildPlugin, loadEsbuild } = await import("../../../main/ui-plugins/build");
	const { readManifest } = await import("../../../main/ui-plugins/manifest");
	const plugin = resolve(import.meta.dirname, "../../../../resources/ui-plugins/examples/session-usage");
	const manifest = await readManifest(plugin);
	if (!manifest?.main) throw new Error("Missing bundled session-usage manifest");
	const built = await buildPlugin(plugin, manifest.main, { inMemory: true });
	if (!built.ok || !built.code) throw new Error(built.ok ? "Missing plugin bundle" : built.error);
	await import("./host-api");
	const { transform } = await loadEsbuild();
	const { code } = await transform(built.code, { format: "cjs" });
	const module = { exports: {} as Record<string, ComponentType> };
	new Function("window", "module", "exports", code)(window, module, module.exports);
	const Meter = module.exports.SessionUsageMeter;
	if (!Meter) throw new Error("Missing SessionUsageMeter export");

	a.getStats.mockResolvedValue({ inputTokens: 12, outputTokens: 0, cost: 0.05 });
	const language = useI18nStore.getState().language;
	useI18nStore.setState({ language: "en" });
	try {
		useSessionsStore.setState({ activeSessionId: remoteA });
		await act(async () =>
			root.render(
				<PluginNameContext.Provider value="session-usage">
					<Meter />
				</PluginNameContext.Provider>,
			),
		);
		expect([...host.querySelectorAll("dd")].map((value) => value.textContent)).toEqual([
			"12",
			"0",
			"—",
			"—",
			"$0.05",
		]);
		expect(host.textContent).toContain("Estimated cost (USD)");
		await act(async () => useSessionsStore.setState({ activeSessionId: null }));
		expect(host.textContent).toContain("Session usage unavailable");
		expect(host.querySelector("dd")).toBeNull();
	} finally {
		await act(async () => root.render(null));
		useI18nStore.setState({ language });
	}
}, 20_000);
