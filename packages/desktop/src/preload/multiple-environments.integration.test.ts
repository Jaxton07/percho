import { EventEmitter } from "node:events";
import {
	CHANNEL_TABLE,
	type EnvironmentMethod,
	LOCAL_ENVIRONMENT,
	type RemoteConnectionStatus,
	SUBSCRIPTION_TABLE,
} from "@percho/shared";
import { expect, it, vi } from "vitest";
import { environmentRouter } from "../main/environment-router";
import { registerInvokeHandlers } from "../main/ipc/invoke";
import { createEnvironmentApi } from "./environment-api";

type Handler = (event: unknown, args: unknown) => unknown;
const handlers = vi.hoisted(() => new Map<string, Handler>());
vi.mock("electron", () => ({
	ipcMain: { handle: (channel: string, handle: Handler) => handlers.set(channel, handle) },
}));
vi.mock("../main/chat-media", () => ({ forgetMedia: vi.fn() }));

const session = { sessionId: "same-session" };
const requestId = "same-approval";
const environment = (id: string) => ({ kind: "ssh" as const, connectionId: id, environmentId: `${id}-data` });
const A = environment("A"),
	B = environment("B");
const boundary = (generation: number) => ({ epoch: "desktop", generation });
const stats = (inputTokens: number) => ({ inputTokens, outputTokens: 0, cost: 0 });
function runtime() {
	let resolve!: (value: ReturnType<typeof stats>) => void;
	const promise = new Promise<ReturnType<typeof stats>>((done) => {
		resolve = done;
	});
	const result = { promise, resolve };
	const invoke = vi.fn((method: EnvironmentMethod, _args: unknown) =>
		method === "getStats" ? result.promise : undefined,
	);
	return { invoke, result };
}

it("keeps concurrent runtime invokes and subscription events bound across a remote reconnect", async () => {
	const events = new EventEmitter();
	const ipc = {
		async invoke(channel: string, args: unknown) {
			return structuredClone(await handlers.get(channel)!({}, structuredClone(args)));
		},
		on: events.on.bind(events),
		removeListener: events.removeListener.bind(events),
	};
	const snapshot = (revision: number, aState: "connected" | "reconnecting"): RemoteConnectionStatus => ({
		...boundary(1),
		revision,
		state: "connected",
		connectionId: B.connectionId,
		environment: B,
		connections: {
			[A.connectionId]: {
				...boundary(revision),
				revision,
				state: aState,
				connectionId: A.connectionId,
				environment: A,
			},
			[B.connectionId]: {
				...boundary(1),
				revision,
				state: "connected",
				connectionId: B.connectionId,
				environment: B,
			},
		},
	});
	let status = snapshot(1, "connected");
	const publish = (revision: number, aState: "connected" | "reconnecting") => {
		status = snapshot(revision, aState);
		events.emit(SUBSCRIPTION_TABLE.onRemoteConnectionStatus.channel, {}, status);
	};
	const emit = (source: typeof A, generation: number, title: string) => {
		const permissions = { ...session, id: requestId, kind: "other", title, message: title };
		events.emit(
			SUBSCRIPTION_TABLE.onPermissionRequest.channel,
			{},
			permissions,
			source,
			boundary(generation),
		);
	};
	const localRespond = vi.fn();
	registerInvokeHandlers(
		{
			remoteGetStatus: CHANNEL_TABLE.remoteGetStatus,
			getStats: CHANNEL_TABLE.getStats,
			respondPermission: CHANNEL_TABLE.respondPermission,
		},
		{ remoteGetStatus: () => status, getStats: () => stats(30), respondPermission: localRespond },
	);
	const a = runtime(),
		b = runtime(),
		replacement = runtime();
	const detachA = environmentRouter.attach(A, a, boundary(1));
	const cleanup = [detachA, environmentRouter.attach(B, b, boundary(1))];
	try {
		const aApi = createEnvironmentApi(ipc, A),
			bApi = createEnvironmentApi(ipc, B);
		const localApi = createEnvironmentApi(ipc, LOCAL_ENVIRONMENT);
		const aTitles: string[] = [],
			bTitles: string[] = [],
			completed: string[] = [];
		cleanup.push(
			aApi.onPermissionRequest((v) => aTitles.push(v.title)),
			bApi.onPermissionRequest((v) => bTitles.push(v.title)),
		);
		const readingA = aApi.getStats(session).then((v) => {
			completed.push("A");
			return v;
		});
		const readingB = bApi.getStats(session).then((v) => {
			completed.push("B");
			return v;
		});
		void readingA.catch(() => {});
		void readingB.catch(() => {});
		await vi.waitFor(() => {
			expect(a.invoke).toHaveBeenCalledExactlyOnceWith("getStats", session);
			expect(b.invoke).toHaveBeenCalledExactlyOnceWith("getStats", session);
		});
		expect(await localApi.getStats(session)).toEqual(stats(30));
		b.result.resolve(stats(20));
		expect(await readingB).toEqual(stats(20));
		expect(completed).toEqual(["B"]);
		a.result.resolve(stats(10));
		expect(await readingA).toEqual(stats(10));

		const allow = { requestId, answer: "allow" } as const,
			deny = { requestId, answer: "deny" } as const;
		emit(A, 1, "A old");
		emit(B, 1, "B first");
		await aApi.respondPermission(deny);
		await bApi.respondPermission(allow);
		expect(a.invoke.mock.calls.slice(1)).toEqual([["respondPermission", deny]]);
		expect(b.invoke.mock.calls.slice(1)).toEqual([["respondPermission", allow]]);

		detachA();
		publish(2, "reconnecting");
		await expect(aApi.respondPermission(allow)).rejects.toThrow(/not connected|not attached/);
		emit(B, 1, "B while A is reconnecting");
		await bApi.respondPermission(deny);
		cleanup.push(environmentRouter.attach(A, replacement, boundary(3)));
		publish(3, "connected");
		detachA(); // Delayed cleanup from the old transport must not detach the replacement.
		emit(A, 1, "stale A");
		emit(A, 3, "A new");
		await aApi.respondPermission(allow);

		expect(aTitles).toEqual(["A old", "A new"]);
		expect(bTitles).toEqual(["B first", "B while A is reconnecting"]);
		expect(b.invoke.mock.calls.slice(1)).toEqual([
			["respondPermission", allow],
			["respondPermission", deny],
		]);
		expect(replacement.invoke).toHaveBeenCalledExactlyOnceWith("respondPermission", allow);
		expect(localRespond).not.toHaveBeenCalled();
	} finally {
		for (const dispose of cleanup) dispose();
		a.result.resolve(stats(0));
		b.result.resolve(stats(0));
		events.removeAllListeners();
	}
});
