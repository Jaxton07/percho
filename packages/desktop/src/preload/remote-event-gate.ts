import {
	CHANNEL_TABLE,
	type EnvironmentRef,
	environmentRef,
	REMOTE_ROUTE_OFFLINE,
	SUBSCRIPTION_TABLE,
	sameEnvironment,
} from "@percho/shared";

type Listener = (event: unknown, payload: unknown, source?: unknown, metadata?: unknown) => void;
export interface EnvironmentIpc {
	invoke(channel: string, args: unknown): Promise<unknown>;
	on(channel: string, listener: Listener): unknown;
	removeListener(channel: string, listener: Listener): unknown;
}

type Gate = {
	allows: (environment: EnvironmentRef, metadata: unknown) => boolean;
	prime: () => void;
	ready: () => Promise<void>;
};
const gates = new WeakMap<EnvironmentIpc, Gate>();

/** One status observer and baseline per IPC instance, installed before exposing the API. */
export function installRemoteEventGate(ipc: EnvironmentIpc, queryBaseline = true): Gate {
	const existing = gates.get(ipc);
	if (existing) {
		if (queryBaseline) void existing.ready().catch(() => {});
		return existing;
	}
	let status: unknown;
	let pending: { promise: Promise<void>; resolve: () => void } | undefined;
	const validStatus = (value: unknown) => {
		if (!value || typeof value !== "object") return false;
		const current = value as Record<string, unknown>;
		if (
			!["disconnected", "checking", "connecting", "stopping", "reconnecting", "connected", "error"].includes(
				current.state as string,
			)
		)
			return false;
		if (current.state !== "connected") return true;
		try {
			const environment = environmentRef(current.environment);
			return environment.kind === "ssh" && environment.connectionId === current.connectionId;
		} catch {
			return false;
		}
	};
	const validEnvelope = (value: unknown): value is Record<string, unknown> => {
		if (!value || typeof value !== "object") return false;
		const candidate = value as Record<string, unknown>;
		return (
			typeof candidate.epoch === "string" &&
			!!candidate.epoch &&
			Number.isSafeInteger(candidate.generation) &&
			(candidate.generation as number) >= 0 &&
			Number.isSafeInteger(candidate.revision) &&
			validStatus(value)
		);
	};
	const accept = (next: unknown): boolean => {
		if (!validEnvelope(next)) return false;
		const candidate = next;
		if (status && typeof status === "object") {
			const previous = status as Record<string, unknown>;
			if (
				candidate.epoch !== previous.epoch ||
				(candidate.revision as number) <= (previous.revision as number)
			)
				return false;
		}
		status = next;
		return true;
	};
	const connected = () => validStatus(status) && (status as Record<string, unknown>).state === "connected";
	const refresh = () => {
		if (pending) return pending.promise;
		let resolve!: () => void;
		let reject!: (error: unknown) => void;
		const promise = new Promise<void>((done, fail) => {
			resolve = done;
			reject = fail;
		});
		const request = { promise, resolve };
		pending = request;
		void ipc.invoke(CHANNEL_TABLE.remoteGetStatus.channel, undefined).then(
			(baseline) => {
				if (pending !== request) return;
				const accepted = accept(baseline);
				const current = status as Record<string, unknown> | undefined;
				pending = undefined;
				if (
					accepted ||
					(validEnvelope(baseline) &&
						current &&
						baseline.epoch === current.epoch &&
						(baseline.revision as number) <= (current.revision as number))
				) {
					if (connected()) resolve();
					else reject(new Error(`${REMOTE_ROUTE_OFFLINE} Remote environment is not connected`));
				} else reject(new Error("Invalid remote status baseline"));
			},
			(error) => {
				if (pending !== request) return;
				pending = undefined;
				reject(error);
			},
		);
		return promise;
	};
	const gate: Gate = {
		prime() {
			void refresh().catch(() => {});
		},
		ready() {
			if (pending) return pending.promise;
			return connected() ? Promise.resolve() : refresh();
		},
		allows(environment, metadata) {
			if (!status || typeof status !== "object" || !metadata || typeof metadata !== "object") return false;
			const current = status as Record<string, unknown>;
			const boundary = metadata as Record<string, unknown>;
			if (
				current.state !== "connected" ||
				typeof current.epoch !== "string" ||
				typeof current.generation !== "number" ||
				current.epoch !== boundary.epoch ||
				current.generation !== boundary.generation ||
				environment.kind !== "ssh" ||
				current.connectionId !== environment.connectionId
			)
				return false;
			try {
				return sameEnvironment(current.environment as EnvironmentRef, environment);
			} catch {
				return false;
			}
		},
	};
	gates.set(ipc, gate);
	ipc.on(SUBSCRIPTION_TABLE.onRemoteConnectionStatus.channel, (_event, next) => {
		if (accept(next) && connected() && pending) {
			const request = pending;
			pending = undefined;
			request.resolve();
		}
	});
	if (queryBaseline) gate.prime();
	return gate;
}
