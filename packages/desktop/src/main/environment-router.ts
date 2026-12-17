import {
	type AnyChannelDef,
	CHANNEL_TABLE,
	type EnvironmentMethod,
	type EnvironmentRef,
	environmentKey,
	environmentRef,
	isEnvironmentInvocation,
	REMOTE_ROUTE_CHANGED,
	REMOTE_ROUTE_OFFLINE,
	type RemoteConnectionBoundary,
} from "@percho/shared";

export interface EnvironmentExecutor {
	invoke(method: EnvironmentMethod, args: unknown): unknown | Promise<unknown>;
}

/** A registered target, never a mutable "current backend". Business identities come from the IPC table. */
export class EnvironmentRouter {
	private readonly channels = new Map<string, { method: string; def: AnyChannelDef }>(
		Object.entries(CHANNEL_TABLE).map(([method, def]) => [def.channel, { method, def }]),
	);
	private readonly local = new Map<string, (args: unknown) => unknown>();
	private readonly remote = new Map<
		string,
		{ executor: EnvironmentExecutor; boundary: RemoteConnectionBoundary }
	>();

	registerLocal(channel: string, handler: (args: unknown) => unknown): void {
		if (!this.channels.has(channel)) throw new Error("Unknown execution channel");
		if (this.local.has(channel)) throw new Error(`Execution handler already registered: ${channel}`);
		this.local.set(channel, handler);
	}

	attach(
		environment: EnvironmentRef,
		executor: EnvironmentExecutor,
		boundary: RemoteConnectionBoundary,
	): () => void {
		const ref = environmentRef(environment);
		if (ref.kind !== "ssh") throw new Error("The local execution environment cannot be replaced");
		const key = environmentKey(ref);
		if (this.remote.has(key)) throw new Error("This remote execution environment is already attached");
		const target = { executor, boundary };
		this.remote.set(key, target);
		return () => {
			if (this.remote.get(key) === target) this.remote.delete(key);
		};
	}

	invoke(channel: string, request: unknown): unknown | Promise<unknown> {
		if (!isEnvironmentInvocation(request) || request.__perchoEnvironment !== 1)
			throw new Error("Invalid environment invocation");
		const entry = this.channels.get(channel);
		if (entry?.def.scope !== "environment") throw new Error("Method is not an execution method");
		entry.def.validate(request.args);
		const environment = environmentRef(request.environment);
		if (environment.kind === "local") {
			const handler = this.local.get(channel);
			if (!handler) throw new Error("Local execution handler is not available");
			return handler(request.args);
		}
		const target = this.remote.get(environmentKey(environment));
		const observed = request.remoteBoundary;
		const changed =
			observed !== undefined &&
			(observed?.epoch !== target?.boundary.epoch || observed?.generation !== target?.boundary.generation);
		if (entry.method === "closeSession") {
			const { boundary, ...args } = request.args as typeof CHANNEL_TABLE.closeSession.args;
			if (
				args.intent === "gc" &&
				(!target ||
					changed ||
					boundary?.epoch !== target.boundary.epoch ||
					boundary.generation !== target.boundary.generation)
			)
				return { closed: false };
			if (target && !changed) return target.executor.invoke("closeSession", args);
		}
		if (!target) {
			throw new Error(
				`${REMOTE_ROUTE_OFFLINE} Execution environment is not attached or its identity has changed`,
			);
		}
		if (changed) throw new Error(`${REMOTE_ROUTE_CHANGED} Remote connection changed`);
		return target.executor.invoke(entry.method as EnvironmentMethod, request.args);
	}
}

export const environmentRouter = new EnvironmentRouter();
