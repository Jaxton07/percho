import {
	type AnyChannelDef,
	CHANNEL_TABLE,
	type EnvironmentMethod,
	type EnvironmentRef,
	environmentKey,
	environmentRef,
	isEnvironmentInvocation,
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
	private remote:
		| { key: string; executor: EnvironmentExecutor; boundary: RemoteConnectionBoundary }
		| undefined;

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
		if (this.remote) throw new Error("A remote execution environment is already attached");
		const target = { key: environmentKey(ref), executor, boundary };
		this.remote = target;
		return () => {
			if (this.remote === target) this.remote = undefined;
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
		const target = this.remote;
		const attached = target?.key === environmentKey(environment);
		if (entry.method === "closeSession") {
			const { boundary, ...args } = request.args as typeof CHANNEL_TABLE.closeSession.args;
			if (
				args.intent === "gc" &&
				(!attached ||
					boundary?.epoch !== target.boundary.epoch ||
					boundary.generation !== target.boundary.generation)
			)
				return { closed: false };
			if (attached) return target.executor.invoke("closeSession", args);
		}
		if (!attached) {
			throw new Error(
				`${REMOTE_ROUTE_OFFLINE} Execution environment is not attached or its identity has changed`,
			);
		}
		return target.executor.invoke(entry.method as EnvironmentMethod, request.args);
	}
}

export const environmentRouter = new EnvironmentRouter();
