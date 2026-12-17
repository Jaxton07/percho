import {
	CHANNEL_TABLE,
	environmentInvocation,
	LOCAL_ENVIRONMENT,
	REMOTE_ROUTE_OFFLINE,
	type RemoteConnectionStatus,
	SUBSCRIPTION_TABLE,
} from "@percho/shared";
import { describe, expect, it, vi } from "vitest";
import { createEnvironmentApi } from "./environment-api";
import type { EnvironmentIpc } from "./remote-event-gate";

const a = { kind: "ssh", connectionId: "a", environmentId: "data" } as const;
const b = { ...a, connectionId: "b" } as const;
const replacement = { ...a, environmentId: "replacement" } as const;
const boundary = (generation: number) => ({ epoch: "run", generation });
function connected(
	environment: typeof a | typeof b | typeof replacement,
	generation: number,
): RemoteConnectionStatus {
	return {
		state: "connected",
		connectionId: environment.connectionId,
		environment,
		revision: 1,
		...boundary(generation),
	};
}
function snapshot(
	revision: number,
	connections: RemoteConnectionStatus["connections"],
): RemoteConnectionStatus {
	return { ...connected(a, 99), revision, connections };
}

function fakeIpc() {
	const listeners = new Map<string, Parameters<EnvironmentIpc["on"]>[1][]>();
	const queries: ((value: unknown) => void)[] = [];
	const route = vi.fn(async (_channel: string, _args: unknown) => []);
	const ipc: EnvironmentIpc = {
		invoke: (channel, args) =>
			channel === CHANNEL_TABLE.remoteGetStatus.channel
				? new Promise((resolve) => queries.push(resolve))
				: route(channel, args),
		on: (channel, listener) => listeners.set(channel, [...(listeners.get(channel) ?? []), listener]),
		removeListener: (channel, listener) =>
			listeners.set(
				channel,
				(listeners.get(channel) ?? []).filter((candidate) => candidate !== listener),
			),
	};
	const emit = (channel: string, payload: unknown, source?: unknown, metadata?: unknown) => {
		for (const listener of listeners.get(channel) ?? []) listener({}, payload, source, metadata);
	};
	return {
		ipc,
		queries,
		route,
		status: (value: RemoteConnectionStatus) =>
			emit(SUBSCRIPTION_TABLE.onRemoteConnectionStatus.channel, value),
		event: (payload: string, source?: unknown, metadata?: unknown) =>
			emit(SUBSCRIPTION_TABLE.onEvent.channel, payload, source, metadata),
	};
}

describe("multi-host preload readiness", () => {
	it("lets B bootstrap and receive events while A is connecting; A reconnect and stale callbacks do not disrupt B", async () => {
		const { ipc, queries, route, status, event } = fakeIpc();
		const apiA = createEnvironmentApi(ipc, a);
		const apiB = createEnvironmentApi(ipc, b);
		const receiveA = vi.fn();
		const receiveB = vi.fn();
		const receiveLocal = vi.fn();
		apiA.onEvent(receiveA);
		apiB.onEvent(receiveB);
		createEnvironmentApi(ipc, LOCAL_ENVIRONMENT).onEvent(receiveLocal);
		const baselineA = apiA.listAllSessions();
		const baselineB = apiB.listAllSessions();
		expect(queries).toHaveLength(2);
		expect(route).not.toHaveBeenCalled();

		status(snapshot(2, { a: { ...connected(a, 1), state: "connecting" }, b: connected(b, 4) }));
		await baselineB;
		expect(route).toHaveBeenCalledExactlyOnceWith(CHANNEL_TABLE.listAllSessions.channel, {
			...environmentInvocation(b, undefined),
			remoteBoundary: boundary(4),
		});
		event("B during A connect", b, boundary(4));
		event("A before ready", a, boundary(1));
		event("local");
		status(snapshot(3, { a: connected(a, 1), b: connected(b, 4) }));
		await baselineA;
		event("same-id", a, boundary(1));
		event("same-id", b, boundary(4));
		event("outer generation", a, boundary(99));
		status(snapshot(4, { a: { ...connected(a, 1), state: "reconnecting" }, b: connected(b, 4) }));
		event("A during reconnect", a, boundary(1));
		event("B during A reconnect", b, boundary(4));
		status(snapshot(5, { a: connected(a, 2), b: connected(b, 4) }));
		status(snapshot(4, { a: connected(a, 1) }));
		status(snapshot(5, { a: connected(a, 1) }));
		status({ ...snapshot(6, {}), epoch: "old-run" });
		// Superseded query callbacks may not overwrite a fresh barrier, even if their payload has a higher revision.
		apiA.onEvent(vi.fn());
		const nextA = apiA.getChannelDirectory({});
		queries[1]?.(snapshot(6, { b: connected(b, 5) }));
		queries[0]?.(snapshot(7, { a: connected(a, 1) }));
		await Promise.resolve();
		await apiB.listAllSessions();
		expect(route).not.toHaveBeenCalledWith(CHANNEL_TABLE.getChannelDirectory.channel, expect.anything());
		event("old A", a, boundary(1));
		event("new A", a, boundary(2));
		event("still B", b, boundary(4));
		queries[2]?.(snapshot(5, { a: connected(a, 2), b: connected(b, 4) }));
		await nextA;
		expect(route).toHaveBeenLastCalledWith(CHANNEL_TABLE.getChannelDirectory.channel, {
			...environmentInvocation(a, {}),
			remoteBoundary: boundary(2),
		});
		expect(receiveA.mock.calls).toEqual([["same-id"], ["new A"]]);
		expect(receiveB.mock.calls).toEqual([
			["B during A connect"],
			["same-id"],
			["B during A reconnect"],
			["still B"],
		]);
		expect(receiveLocal).toHaveBeenCalledExactlyOnceWith("local");
	});

	it("honors the latest complete map when parallel status queries return out of order", async () => {
		const { ipc, queries, route } = fakeIpc();
		const first = createEnvironmentApi(ipc, a).listAllSessions();
		const second = createEnvironmentApi(ipc, b).listAllSessions();
		queries[1]?.(snapshot(2, { b: connected(b, 3) }));
		await second;
		queries[0]?.(snapshot(1, { a: connected(a, 1), b: connected(b, 3) }));
		await expect(first).rejects.toThrow(REMOTE_ROUTE_OFFLINE);
		expect(route).toHaveBeenCalledExactlyOnceWith(CHANNEL_TABLE.listAllSessions.channel, {
			...environmentInvocation(b, undefined),
			remoteBoundary: boundary(3),
		});
	});

	it.each([
		["omitted", {}],
		["wrong key", { a: connected(b, 1) }],
		["wrong epoch", { a: { ...connected(a, 1), epoch: "other" } }],
		["missing generation", { a: { ...connected(a, 1), generation: undefined } }],
		["changed identity", { a: connected(replacement, 1) }],
	] as const)(
		"fails closed for a %s record without routing to the aggregate or suppressing B",
		async (_label, records) => {
			const { ipc, queries, route, status, event } = fakeIpc();
			const apiA = createEnvironmentApi(ipc, a);
			const apiB = createEnvironmentApi(ipc, b);
			const receiveA = vi.fn();
			const receiveB = vi.fn();
			apiA.onEvent(receiveA);
			apiB.onEvent(receiveB);
			status(snapshot(1, { a: connected(a, 1), b: connected(b, 2) }));
			event("A initially available", a, boundary(1));
			const latest = snapshot(2, { ...records, b: connected(b, 2) });
			status(latest);
			const rejected = expect(apiA.listAllSessions()).rejects.toThrow(REMOTE_ROUTE_OFFLINE);
			queries[2]?.(latest);
			await rejected;
			await apiB.listAllSessions();
			event("A stale", a, boundary(1));
			event("A outer fallback", a, boundary(99));
			event("wrong source identity", { ...b, environmentId: "other-data" }, boundary(2));
			event("B valid", b, boundary(2));
			expect(receiveA).toHaveBeenCalledExactlyOnceWith("A initially available");
			expect(receiveB).toHaveBeenCalledExactlyOnceWith("B valid");
			expect(route).toHaveBeenCalledExactlyOnceWith(CHANNEL_TABLE.listAllSessions.channel, {
				...environmentInvocation(b, undefined),
				remoteBoundary: boundary(2),
			});
		},
	);

	it("does not reroute an approval to a new attachment while a subscription refresh is pending", async () => {
		const { ipc, queries, route, status } = fakeIpc();
		const api = createEnvironmentApi(ipc, a);
		status(snapshot(1, { a: connected(a, 1) }));
		api.onEvent(vi.fn());
		expect(queries).toHaveLength(2);
		const approval = api.respondPermission({ requestId: "same-id", answer: "allow" });
		status(snapshot(2, { a: connected(a, 2) }));
		await expect(approval).rejects.toThrow(REMOTE_ROUTE_OFFLINE);
		expect(route).not.toHaveBeenCalled();
	});

	it("rejects an approval while A is offline instead of waiting for its replacement", async () => {
		const { ipc, route, status } = fakeIpc();
		const api = createEnvironmentApi(ipc, a);
		status(snapshot(1, { a: connected(a, 1), b: connected(b, 1) }));
		status(snapshot(2, { b: connected(b, 1) }));
		const approval = api.respondPermission({ requestId: "same-id", answer: "allow" });
		status(snapshot(3, { a: connected(a, 2), b: connected(b, 1) }));
		await expect(approval).rejects.toThrow(REMOTE_ROUTE_OFFLINE);
		expect(route).not.toHaveBeenCalled();
	});

	it("sends an approval on its known attachment without waiting for a subscription refresh", async () => {
		const { ipc, queries, route, status } = fakeIpc();
		const api = createEnvironmentApi(ipc, a);
		status(snapshot(1, { a: connected(a, 1) }));
		api.onEvent(vi.fn());
		expect(queries).toHaveLength(2);
		const args = { requestId: "same-id", answer: "allow" } as const;
		const approval = api.respondPermission(args);
		await Promise.resolve();
		expect(route).toHaveBeenCalledExactlyOnceWith(CHANNEL_TABLE.respondPermission.channel, {
			...environmentInvocation(a, args),
			remoteBoundary: boundary(1),
		});
		await approval;
	});

	it("does not send a query if its ready attachment is replaced before dispatch", async () => {
		const { ipc, route, status } = fakeIpc();
		const request = createEnvironmentApi(ipc, a).listAllSessions();
		status(snapshot(1, { a: connected(a, 1) }));
		status(snapshot(2, { a: connected(a, 2) }));
		await expect(request).rejects.toThrow(REMOTE_ROUTE_OFFLINE);
		expect(route).not.toHaveBeenCalled();
	});
});
