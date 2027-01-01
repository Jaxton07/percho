import {
	CHANNEL_TABLE,
	type EnvironmentRef,
	environmentKey,
	environmentRef,
	REMOTE_ROUTE_OFFLINE,
	type RemoteEventBoundary,
	SUBSCRIPTION_TABLE,
} from "@percho/shared";

type Listener = (event: unknown, payload: unknown, source?: unknown, metadata?: unknown) => void;
export interface EnvironmentIpc {
	invoke(channel: string, args: unknown): Promise<unknown>;
	on(channel: string, listener: Listener): unknown;
	removeListener(channel: string, listener: Listener): unknown;
}

type SshEnvironment = Extract<EnvironmentRef, { kind: "ssh" }>;
type Gate = {
	allows: (environment: SshEnvironment, metadata: unknown) => boolean;
	prime: (environment: SshEnvironment, force?: boolean) => void;
	whenReady: <T>(
		environment: SshEnvironment,
		send: (boundary: RemoteEventBoundary) => Promise<T>,
		waitForRefresh: boolean,
	) => Promise<T>;
};
type Snapshot = { epoch: string; revision: number; routes: Map<string, RemoteEventBoundary> };
const gates = new WeakMap<EnvironmentIpc, Gate>();

function record(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

function version(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function readSnapshot(value: unknown): Snapshot | undefined {
	if (!record(value) || typeof value.epoch !== "string" || !value.epoch || !version(value.revision)) return;
	const { epoch, revision, connections } = value;
	const routes = new Map<string, RemoteEventBoundary>();
	const addRoute = (candidate: unknown, connectionId: unknown) => {
		if (
			!record(candidate) ||
			candidate.state !== "connected" ||
			candidate.connectionId !== connectionId ||
			candidate.epoch !== epoch ||
			!version(candidate.generation)
		)
			return false;
		try {
			const environment = environmentRef(candidate.environment);
			if (environment.kind !== "ssh" || environment.connectionId !== connectionId) return false;
			routes.set(environmentKey(environment), { epoch, generation: candidate.generation });
			return true;
		} catch {
			return false;
		}
	};
	if (connections !== undefined) {
		if (!record(connections)) return;
		// A full snapshot replaces the set of routes. Malformed entries are unavailable, not carried forward.
		for (const [id, candidate] of Object.entries(connections)) addRoute(candidate, id);
	} else {
		if (!version(value.generation)) return;
		if (value.state === "connected") {
			if (!addRoute(value, value.connectionId)) return;
		} else if (
			typeof value.state !== "string" ||
			!["disconnected", "checking", "connecting", "stopping", "reconnecting", "error"].includes(value.state)
		) {
			return;
		}
	}
	return { epoch, revision, routes };
}

const offline = () =>
	new Error(`${REMOTE_ROUTE_OFFLINE} Remote environment is not connected or its identity has changed`);

/** One status observer per IPC instance; readiness queries and waiters belong to the bound environment. */
export function installRemoteEventGate(ipc: EnvironmentIpc): Gate {
	const existing = gates.get(ipc);
	if (existing) return existing;

	let status: Snapshot | undefined;
	const pending = new Map<
		string,
		{ promise: Promise<RemoteEventBoundary>; resolve: (boundary: RemoteEventBoundary) => void }
	>();
	const accept = (next: Snapshot) => {
		if (status && (next.epoch !== status.epoch || next.revision <= status.revision)) return false;
		status = next;
		return true;
	};
	const refresh = (key: string) => {
		const previous = pending.get(key);
		if (previous) return previous.promise;
		let resolve!: (boundary: RemoteEventBoundary) => void;
		let reject!: (error: unknown) => void;
		const promise = new Promise<RemoteEventBoundary>((done, fail) => {
			resolve = done;
			reject = fail;
		});
		const request = { promise, resolve };
		pending.set(key, request);
		void ipc.invoke(CHANNEL_TABLE.remoteGetStatus.channel, undefined).then(
			(baseline) => {
				if (pending.get(key) !== request) return;
				pending.delete(key);
				const next = readSnapshot(baseline);
				// A newer snapshot may already have arrived through another target's query or the observer.
				if (!next || (!accept(next) && next.epoch !== status?.epoch)) {
					reject(new Error("Invalid remote status baseline"));
					return;
				}
				const route = status?.routes.get(key);
				if (route) resolve(route);
				else reject(offline());
			},
			(error) => {
				if (pending.get(key) !== request) return;
				pending.delete(key);
				reject(error);
			},
		);
		return promise;
	};
	const matches = (key: string, boundary: unknown) => {
		const route = status?.routes.get(key);
		return (
			!!route &&
			record(boundary) &&
			route.epoch === boundary.epoch &&
			route.generation === boundary.generation
		);
	};
	const gate: Gate = {
		prime(environment, force) {
			const key = environmentKey(environment);
			if (force || !status?.routes.has(key)) void refresh(key).catch(() => {});
		},
		whenReady(environment, send, waitForRefresh) {
			const key = environmentKey(environment);
			const observed = status?.routes.get(key);
			// A mutation submitted while offline must not wait for and acquire a different attachment.
			if (!waitForRefresh && !observed) return Promise.reject(offline());
			const fresh = waitForRefresh ? pending.get(key)?.promise : undefined;
			return (fresh ?? (observed ? Promise.resolve(observed) : refresh(key))).then((boundary) => {
				if (!matches(key, boundary)) throw offline();
				return send(boundary);
			});
		},
		allows(environment, metadata) {
			return matches(environmentKey(environment), metadata);
		},
	};
	gates.set(ipc, gate);
	ipc.on(SUBSCRIPTION_TABLE.onRemoteConnectionStatus.channel, (_event, value) => {
		const next = readSnapshot(value);
		if (!next || !accept(next)) return;
		for (const [key, request] of pending) {
			const route = next.routes.get(key);
			if (!route) continue;
			pending.delete(key);
			request.resolve(route);
		}
	});
	return gate;
}
