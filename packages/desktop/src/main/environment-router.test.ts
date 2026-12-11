import {
	CHANNEL_TABLE,
	type EnvironmentInvocation,
	type EnvironmentRef,
	environmentEntityId,
	environmentEntityKey,
	environmentInvocation,
	LOCAL_ENVIRONMENT,
	SUBSCRIPTION_TABLE,
} from "@percho/shared";
import { describe, expect, it, vi } from "vitest";
import { createEnvironmentApi } from "../preload/environment-api";
import { EnvironmentRouter } from "./environment-router";

const remote: EnvironmentRef = { kind: "ssh", connectionId: "company", environmentId: "remote-data" };
const status = {
	state: "connected",
	revision: 1,
	epoch: "run",
	generation: 1,
	connectionId: remote.connectionId,
	environment: remote,
};

describe("bound environment execution through the public API", () => {
	it("keeps local and remote calls fixed, including a completion after another call", async () => {
		const router = new EnvironmentRouter();
		let finish: (value: string) => void = () => {};
		let invoked!: () => void;
		const started = new Promise<void>((resolve) => {
			invoked = resolve;
		});
		const local = vi.fn(() => "local-result");
		const remoteInvoke = vi.fn(
			() =>
				new Promise<string>((resolve) => {
					finish = resolve;
					invoked();
				}),
		);
		router.registerLocal(CHANNEL_TABLE.exportSession.channel, local);
		router.attach(remote, { invoke: remoteInvoke }, { epoch: "main", generation: 1 });
		const ipc = {
			invoke: async (channel: string, args: unknown) =>
				channel === CHANNEL_TABLE.remoteGetStatus.channel
					? status
					: router.invoke(channel, args as EnvironmentInvocation),
			on: vi.fn(),
			removeListener: vi.fn(),
		};
		const remoteApi = createEnvironmentApi(ipc, remote);
		const localApi = createEnvironmentApi(ipc, LOCAL_ENVIRONMENT);
		const pending = remoteApi.exportSession({ sessionId: "same-id", format: "jsonl" });
		expect(await localApi.exportSession({ sessionId: "same-id", format: "jsonl" })).toBe("local-result");
		await started;
		finish("remote-result");
		expect(await pending).toBe("remote-result");
		expect(local).toHaveBeenCalledExactlyOnceWith({ sessionId: "same-id", format: "jsonl" });
		expect(remoteInvoke).toHaveBeenCalledExactlyOnceWith("exportSession", {
			sessionId: "same-id",
			format: "jsonl",
		});
	});

	it("rejects unknown, changed, detached and native targets without falling back locally", async () => {
		const router = new EnvironmentRouter();
		const local = vi.fn(),
			execute = vi.fn();
		router.registerLocal(CHANNEL_TABLE.prompt.channel, local);
		expect(() =>
			router.invoke(
				CHANNEL_TABLE.prompt.channel,
				environmentInvocation(remote, { sessionId: "same", text: "write" }),
			),
		).toThrow("not attached");
		const detach = router.attach(remote, { invoke: execute }, { epoch: "main", generation: 1 });
		const changed = { ...remote, environmentId: "replacement" } as EnvironmentRef;
		expect(() =>
			router.invoke(
				CHANNEL_TABLE.prompt.channel,
				environmentInvocation(changed, { sessionId: "same", text: "write" }),
			),
		).toThrow("identity");
		expect(() =>
			router.invoke("unknown:method", environmentInvocation(remote, { sessionId: "same", text: "write" })),
		).toThrow("not an execution");
		for (const def of Object.values(CHANNEL_TABLE).filter((entry) => entry.scope === "desktop")) {
			expect(() =>
				router.invoke(def.channel, environmentInvocation(remote, { sessionId: "same", text: "write" })),
			).toThrow("not an execution");
		}
		detach();
		detach();
		expect(() =>
			router.invoke(
				CHANNEL_TABLE.prompt.channel,
				environmentInvocation(remote, { sessionId: "same", text: "write" }),
			),
		).toThrow("not attached");
		expect(local).not.toHaveBeenCalled();
		expect(execute).not.toHaveBeenCalled();
	});

	it("binds an immutable copy and does not allow replacing local or attaching a second remote", async () => {
		const router = new EnvironmentRouter();
		const mutable = { kind: "ssh" as const, connectionId: "company", environmentId: "original" };
		const calls: unknown[] = [];
		const api = createEnvironmentApi(
			{
				invoke: async (channel, request) => {
					if (channel === CHANNEL_TABLE.remoteGetStatus.channel) return status;
					calls.push(request);
				},
				on: vi.fn(),
				removeListener: vi.fn(),
			},
			mutable,
		);
		mutable.environmentId = "replacement";
		await api.listAllSessions();
		expect(calls).toEqual([environmentInvocation({ ...mutable, environmentId: "original" }, undefined)]);
		expect("openPath" in api).toBe(false);
		expect("saveUiState" in api).toBe(false);
		const boundary = { epoch: "main", generation: 1 };
		expect(() => router.attach(LOCAL_ENVIRONMENT, { invoke: vi.fn() }, boundary)).toThrow(
			"cannot be replaced",
		);
		router.attach(remote, { invoke: vi.fn() }, boundary);
		expect(() => router.attach(remote, { invoke: vi.fn() }, boundary)).toThrow("already attached");
	});

	it("isolates entity keys even for identical IDs, paths and delimiter-like characters", () => {
		for (const id of ["same-id", "/work/公司/a:b", '["local","id"]']) {
			const localKey = environmentEntityKey(LOCAL_ENVIRONMENT, id);
			const remoteKey = environmentEntityKey(remote, id);
			expect(localKey).not.toBe(remoteKey);
			expect(environmentEntityId(remote, remoteKey)).toBe(id);
			expect(() => environmentEntityId(LOCAL_ENVIRONMENT, remoteKey)).toThrow("different execution");
		}
	});

	it("only delivers matching events and removes the exact bound listener", () => {
		const listeners: Array<(event: unknown, payload: unknown, source?: unknown, metadata?: unknown) => void> =
			[];
		let statusListener: (event: unknown, payload: unknown) => void = () => {};
		const ipc = {
			invoke: vi.fn(async () => undefined),
			on: vi.fn((channel: string, listener: (typeof listeners)[number]) => {
				if (channel === SUBSCRIPTION_TABLE.onRemoteConnectionStatus.channel) statusListener = listener;
				else listeners.push(listener);
			}),
			removeListener: vi.fn(),
		};
		const local = vi.fn(),
			foreign = vi.fn();
		const offLocal = createEnvironmentApi(ipc, LOCAL_ENVIRONMENT).onEvent(local);
		const offRemote = createEnvironmentApi(ipc, remote).onEvent(foreign);
		const payload = { sessionId: "same-id", event: { type: "agent_end", messages: [] } };
		const boundary = { epoch: "run", generation: 1 };
		statusListener(
			{},
			{
				revision: 1,
				state: "connected",
				...boundary,
				connectionId: remote.connectionId,
				environment: remote,
			},
		);
		for (const listener of listeners) {
			listener({}, payload);
			listener({}, payload, remote, boundary);
			listener({}, payload, { ...remote, environmentId: "replacement" });
			listener({}, payload, { kind: "invalid" });
		}
		expect(local).toHaveBeenCalledExactlyOnceWith(payload);
		expect(foreign).toHaveBeenCalledExactlyOnceWith(payload);
		offLocal();
		offRemote();
		expect(ipc.removeListener.mock.calls).toEqual(listeners.map((listener) => ["pi:event", listener]));
	});
});
