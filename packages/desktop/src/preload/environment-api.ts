import {
	CHANNEL_TABLE,
	type EnvironmentApi,
	type EnvironmentRef,
	environmentInvocation,
	environmentRef,
	LOCAL_ENVIRONMENT,
	SUBSCRIPTION_TABLE,
	sameEnvironment,
} from "@percho/shared";

import { type EnvironmentIpc, installRemoteEventGate } from "./remote-event-gate";

type Listener = (event: unknown, payload: unknown, source?: unknown, metadata?: unknown) => void;

export function eventBelongsTo(source: unknown, environment: EnvironmentRef): boolean {
	try {
		return sameEnvironment(source === undefined ? LOCAL_ENVIRONMENT : environmentRef(source), environment);
	} catch {
		return false;
	}
}

/** Derived from the same tables as the legacy API; no extra business channel or reflective proxy. */
export function createEnvironmentApi(ipc: EnvironmentIpc, environment: EnvironmentRef): EnvironmentApi {
	const bound = environmentRef(environment);
	const gate = installRemoteEventGate(ipc);
	if (bound.kind === "ssh") gate.prime(bound);
	const invoke = Object.fromEntries(
		Object.entries(CHANNEL_TABLE)
			.filter(([, def]) => def.scope === "environment")
			.map(([key, def]) => [
				key,
				(args: unknown) => {
					// GC already carries its observed generation in args; never queue it behind readiness.
					const gc = key === "closeSession" && (args as { intent?: unknown } | null)?.intent === "gc";
					if (bound.kind === "local" || gc)
						return ipc.invoke(def.channel, environmentInvocation(bound, args));
					// Snapshot reads can wait for subscription bootstrapping; writes must use the observed attachment.
					return gate.whenReady(
						bound,
						(remoteBoundary) => ipc.invoke(def.channel, environmentInvocation(bound, args, remoteBoundary)),
						def.operation === "read",
					);
				},
			]),
	);
	const subscriptions = Object.fromEntries(
		Object.entries(SUBSCRIPTION_TABLE)
			.filter(([, def]) => def.scope === "environment")
			.map(([key, def]) => [
				key,
				(cb: (payload: unknown) => void) => {
					const listener: Listener = (_event, payload, source, metadata) => {
						if (eventBelongsTo(source, bound) && (bound.kind === "local" || gate.allows(bound, metadata))) {
							cb(payload);
						}
					};
					ipc.on(def.channel, listener);
					if (bound.kind === "ssh") gate.prime(bound, true);
					return () => ipc.removeListener(def.channel, listener);
				},
			]),
	);
	return { ...invoke, ...subscriptions } as EnvironmentApi;
}
