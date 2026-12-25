import {
	APP_CHANNELS,
	environmentInvocation,
	LOCAL_ENVIRONMENT,
	REMOTE_CHANNELS,
	SESSION_CHANNELS,
} from "@percho/shared";
import { describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({
	handlers: new Map<string, (_event: unknown, args?: unknown) => unknown>(),
	warn: vi.fn(),
}));
vi.mock("electron", () => ({
	ipcMain: {
		handle: (channel: string, handler: (_event: unknown, args?: unknown) => unknown) =>
			fixture.handlers.set(channel, handler),
	},
}));

import { createEnvironmentApi } from "../../preload/environment-api";
import { environmentRouter } from "../environment-router";
import { logRendererRemoteDiagnostic } from "../remote-diagnostics";
import { registerInvokeHandlers } from "./invoke";

vi.mock("@percho/backend", () => ({ createLogger: () => ({ warn: fixture.warn }) }));

describe("public IPC target boundary", () => {
	it("validates desktop rules and no-argument calls before side effects, preserving domain payloads", () => {
		const set = vi.fn(),
			get = vi.fn(),
			save = vi.fn();
		const { setUsageStatsEnabled, getUsageStatsEnabled, saveUiState } = APP_CHANNELS;
		registerInvokeHandlers(
			{ setUsageStatsEnabled, getUsageStatsEnabled, saveUiState },
			{ setUsageStatsEnabled: set, getUsageStatsEnabled: get, saveUiState: save },
		);
		const invoke = (channel: string, args?: unknown) => {
			const fn = fixture.handlers.get(channel);
			if (!fn) throw new Error("missing");
			return fn({}, args);
		};
		for (const payload of [undefined, { enabled: "false" }, { enabled: true, unexpected: 1 }])
			expect(() => invoke(setUsageStatsEnabled.channel, payload)).toThrow("Invalid");
		expect(() => invoke(getUsageStatsEnabled.channel, {})).toThrow("Invalid");
		expect(set).not.toHaveBeenCalled();
		expect(get).not.toHaveBeenCalled();
		invoke(getUsageStatsEnabled.channel);
		invoke(setUsageStatsEnabled.channel, { enabled: false });
		invoke(saveUiState.channel, { state: { theme: "dark" } });
		expect(get).toHaveBeenCalledOnce();
		expect(set).toHaveBeenCalledExactlyOnceWith({ enabled: false }, {});
		expect(save).toHaveBeenCalledExactlyOnceWith({ state: { theme: "dark" } }, {});
	});
	it("persists renderer diagnostic categories without raw connection details", () => {
		const { remoteReportDiagnostic } = REMOTE_CHANNELS;
		registerInvokeHandlers(
			{ remoteReportDiagnostic },
			{ remoteReportDiagnostic: logRendererRemoteDiagnostic },
		);
		const report = fixture.handlers.get(remoteReportDiagnostic.channel);
		if (!report) throw new Error("IPC not registered");
		const payload = { kind: "sync-failed", connectionId: "private-host" };
		expect(() => report({}, { ...payload, detail: "raw error" })).toThrow();
		expect(() => report({}, { ...payload, kind: "raw error" })).toThrow();
		expect(fixture.warn).not.toHaveBeenCalled();
		report({}, payload);
		expect(fixture.warn).toHaveBeenCalledExactlyOnceWith("Session availability", {
			category: "sync-failed",
			connection: expect.stringMatching(/^[0-9a-f]{16}$/),
		});
	});
	it("never queues an automatic close behind preload readiness or delivers it to a later attachment", async () => {
		const remote = { kind: "ssh" as const, connectionId: "company", environmentId: "data" };
		const channel = SESSION_CHANNELS.closeSession.channel;
		registerInvokeHandlers(
			{ closeSession: SESSION_CHANNELS.closeSession },
			{
				closeSession: () => ({ closed: true }),
			},
		);
		const deliveries: Array<() => void> = [];
		const api = createEnvironmentApi(
			{
				invoke: (name, args) =>
					new Promise((resolve, reject) => {
						// Baseline never replies; a GC must not wait for it.
						if (name !== channel) return;
						deliveries.push(() => {
							try {
								resolve(fixture.handlers.get(name)?.({}, args));
							} catch (error) {
								reject(error);
							}
						});
					}),
				on: () => {},
				removeListener: () => {},
			},
			remote,
		);
		const first = vi.fn(() => ({ closed: true }));
		const next = vi.fn(() => ({ closed: true }));
		const boundary = { epoch: "main", generation: 1 };
		const close = { sessionId: "idle", intent: "gc" as const, boundary };
		const detachFirst = environmentRouter.attach(remote, { invoke: first }, boundary);
		let detachNext: (() => void) | undefined;
		try {
			const delayed = api.closeSession(close);
			expect(deliveries).toHaveLength(1);
			detachFirst();
			detachNext = environmentRouter.attach(remote, { invoke: next }, { ...boundary, generation: 2 });
			deliveries.shift()?.();
			await expect(delayed).resolves.toEqual({ closed: false });
			expect(first).not.toHaveBeenCalled();
			expect(next).not.toHaveBeenCalled();

			const fresh = api.closeSession({ ...close, boundary: { ...boundary, generation: 2 } });
			deliveries.shift()?.();
			await expect(fresh).resolves.toEqual({ closed: true });
			expect(next).toHaveBeenCalledExactlyOnceWith("closeSession", { sessionId: "idle", intent: "gc" });
		} finally {
			detachFirst();
			detachNext?.();
		}
	});
	it("preserves Electron provenance for native handlers without adding it to the payload", () => {
		const handler = vi.fn();
		registerInvokeHandlers({ menu: APP_CHANNELS.showComposerEditMenu }, { menu: handler });
		const native = fixture.handlers.get(APP_CHANNELS.showComposerEditMenu.channel);
		const event = { sender: {}, senderFrame: {} };
		const args = { token: "editor", x: 10, y: 20 };
		native?.(event, args);
		expect(handler).toHaveBeenCalledWith(args, event);
	});
	it("rejects implicit execution and mismatched environments; native methods remain desktop-owned", async () => {
		const branch = vi.fn(async () => "local-main");
		const pick = vi.fn(async () => "/local");
		registerInvokeHandlers(
			{ getGitBranch: APP_CHANNELS.getGitBranch, pickDirectory: APP_CHANNELS.pickDirectory },
			{ getGitBranch: branch, pickDirectory: pick },
		);
		const execute = fixture.handlers.get(APP_CHANNELS.getGitBranch.channel);
		const native = fixture.handlers.get(APP_CHANNELS.pickDirectory.channel);
		if (!execute || !native) throw new Error("IPC not registered");
		expect(() => execute({}, { cwd: "/same" })).toThrow("Invalid environment invocation");
		expect(branch).not.toHaveBeenCalled();
		expect(await execute({}, environmentInvocation(LOCAL_ENVIRONMENT, { cwd: "/same" }))).toBe("local-main");
		const remote = { kind: "ssh" as const, connectionId: "company", environmentId: "data" };
		const invoke = vi.fn(async () => "remote-main");
		const detach = environmentRouter.attach(remote, { invoke }, { epoch: "main", generation: 1 });
		try {
			expect(await execute({}, environmentInvocation(remote, { cwd: "/same" }))).toBe("remote-main");
			expect(invoke).toHaveBeenCalledWith("getGitBranch", { cwd: "/same" });
			expect(() =>
				execute({}, environmentInvocation({ ...remote, environmentId: "replacement" }, { cwd: "/same" })),
			).toThrow("identity has changed");
			expect(await native({})).toBe("/local");
			expect(() => native({}, environmentInvocation(remote, undefined))).toThrow("not an execution method");
			expect(pick).toHaveBeenCalledTimes(1);
		} finally {
			detach();
		}
	});
});
