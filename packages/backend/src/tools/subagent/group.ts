import { AsyncResource } from "node:async_hooks";
import { existsSync } from "node:fs";
import type { AgentSession, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	extractSubagentRuns,
	isActiveSubagent,
	type SubagentRunData,
	UI_RESULT_CUSTOM_TYPE,
	UI_RESULT_VERSION,
	type UiResult,
	uiResultEntries,
} from "@percho/shared";
import type { SubagentDefinition } from "./agents";
import { type RunSubagentDeps, runSubagent, type SingleResult } from "./runner";
import { subagentLoadout } from "./tool-names";

type Source = Pick<UiResult, "sourceEntryId" | "rootToolCallId" | "toolCallId" | "order">;
type PreparedTask = { agent: SubagentDefinition; title: string; task: string };
type Call = { source: Source; results: SingleResult[] };
type Execution = {
	call: Call;
	index: number;
	input: PreparedTask;
	ctx: ExtensionContext;
	controller: AbortController;
	completion: Promise<void>;
	complete: () => void;
};

/** One writable parent owns one scheduler. Durable facts live only in that parent's SDK entries. */
export class SubagentGroup {
	private readonly sources = new Map<string, Source>();
	private readonly executions = new Map<string, Execution>();
	private running = 0;
	private parentId?: string;
	private closed = false;
	private closing = false;
	private shutdownPromise?: Promise<void>;
	private append?: (type: string, data: unknown) => void;
	clearSources(): void {
		this.sources.clear();
	}
	constructor(
		private readonly deps: RunSubagentDeps & {
			parent: (sessionId: string) => AgentSession;
			onSnapshot?: (sessionId: string, runs: SubagentRunData[]) => void;
			onError: (error: unknown) => void;
		},
	) {}

	/** Source authentication and nesting are owned by the existing UI-result extension. */
	noteCall(source: Source, append: (type: string, data: unknown) => void): void {
		this.append = append;
		this.sources.set(source.toolCallId, source);
	}

	private parent(ctx: ExtensionContext): AgentSession {
		if (this.closed) throw new Error("Subagent parent is closing");
		const id = ctx.sessionManager.getSessionId();
		if (this.parentId && this.parentId !== id) throw new Error("Subagent parent changed");
		const parent = this.deps.parent(id);
		if (parent.sessionManager.getSessionFile() !== ctx.sessionManager.getSessionFile())
			throw new Error("Subagent source does not belong to this parent");
		this.parentId = id;
		return parent;
	}

	private snapshots(parent: AgentSession) {
		return uiResultEntries(parent.sessionManager.getBranch()).filter(
			(r) =>
				r.data.payload.kind === "subagent" &&
				r.data.payload.runs.every((run) => run.parentSessionId === parent.sessionId),
		);
	}

	list(ctx: ExtensionContext): SubagentRunData[] {
		return this.snapshot(this.parent(ctx));
	}
	snapshot(parent: AgentSession): SubagentRunData[] {
		return this.snapshots(parent).flatMap((record) =>
			record.data.payload.kind === "subagent"
				? record.data.payload.runs.map((run) => {
						if (run.shortId && this.executions.has(run.shortId)) return run;
						return isActiveSubagent(run.status)
							? {
									...run,
									status: "interrupted" as const,
									error: "Execution was interrupted; not resumed automatically",
								}
							: run;
					})
				: [],
		);
	}

	inspect(ctx: ExtensionContext, shortId?: string): SubagentRunData[] {
		const runs = this.list(ctx);
		if (!shortId) return runs;
		const run = runs.find((run) => run.shortId === shortId);
		if (!run) throw new Error(`Unknown subagent ${shortId} in this parent and branch`);
		return [run];
	}

	private persist(call: Call, ctx: ExtensionContext): void {
		const parent = this.parent(ctx);
		if (!parent.sessionManager.getBranch().some((entry) => entry.id === call.source.sourceEntryId))
			throw new Error("Subagent source branch is no longer current");
		const runs = extractSubagentRuns({ results: call.results });
		if (!runs) throw new Error("Missing accepted subagent facts");
		const data: UiResult = {
			version: UI_RESULT_VERSION,
			...call.source,
			timestamp: Date.now(),
			payload: { kind: "subagent", runs },
		};
		if (!this.append) throw new Error("Subagent persistence host is unavailable");
		this.append(UI_RESULT_CUSTOM_TYPE, data);
		this.deps.onSnapshot?.(parent.sessionId, this.list(ctx));
	}

	accept(ctx: ExtensionContext, callId: string, tasks: PreparedTask[]): SingleResult[] {
		if (this.closing) throw new Error("Subagent parent is closing");
		const parent = this.parent(ctx);
		const source = this.sources.get(callId);
		if (!source) throw new Error("Subagent call has no authenticated SDK source");
		const previous = this.snapshots(parent).find(
			(record) => record.data.sourceEntryId === source.sourceEntryId && record.data.toolCallId === callId,
		);
		if (previous?.data.payload.kind === "subagent")
			return previous.data.payload.runs.map((run) => ({
				...run,
				content: run.report,
				exitCode: run.exitCode ?? -1,
				artifactPaths: { jsonlPath: run.sessionFile },
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					cost: 0,
					totalTokens: { tokens: run.tokens ?? 0 },
				},
				task: run.task ?? "",
			}));
		const ids = parent.sessionManager.getEntries().flatMap((entry) => {
			if (entry.type !== "custom" || entry.customType !== UI_RESULT_CUSTOM_TYPE) return [];
			const data = entry.data as UiResult;
			return data?.payload?.kind === "subagent"
				? data.payload.runs.flatMap((run) =>
						run.parentSessionId === parent.sessionId && /^A[1-9]\d*$/.test(run.shortId ?? "")
							? [Number(run.shortId?.slice(1))]
							: [],
					)
				: [];
		});
		const next = ids.reduce((largest, id) => Math.max(largest, id), 0) + 1;
		const call: Call = {
			source,
			results: tasks.map((task, index) => ({
				shortId: `A${next + index}`,
				parentSessionId: parent.sessionId,
				round: 1,
				agent: task.agent.name,
				title: task.title,
				task: task.task,
				...subagentLoadout(parent, task.agent),
				status: "queued",
				exitCode: -1,
				index: tasks.length > 1 ? index + 1 : undefined,
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, totalTokens: { tokens: 0 } },
				artifactPaths: {},
			})),
		};
		for (const [index, input] of tasks.entries()) {
			let complete!: () => void;
			const completion = new Promise<void>((done) => {
				complete = done;
			});
			const result = call.results[index];
			if (!result?.shortId) throw new Error("Missing subagent slot");
			this.executions.set(result.shortId, {
				call,
				index,
				input,
				ctx,
				controller: new AbortController(),
				completion,
				complete,
			});
		}
		try {
			this.persist(call, ctx);
		} catch (error) {
			for (const result of call.results) if (result.shortId) this.executions.delete(result.shortId);
			throw error;
		}
		const accepted = structuredClone(call.results);
		queueMicrotask(() => this.drain());
		return accepted;
	}

	hasActive(): boolean {
		return this.executions.size > 0;
	}

	private drain(): void {
		if (this.closing) return;
		for (const execution of this.executions.values()) {
			if (this.running >= 4) break;
			if (execution.call.results[execution.index]?.status !== "queued") continue;
			this.running++;
			execution.call.results[execution.index] = {
				...(execution.call.results[execution.index] as SingleResult),
				status: "starting",
			};
			void this.run(execution);
		}
	}

	private async run(execution: Execution): Promise<void> {
		const { call, index, input, ctx, controller } = execution;
		const identity = call.results[index];
		if (!identity?.shortId) throw new Error("Missing subagent identity");
		// Progress writes the authenticated parent's facts, outside the child's extension execution scope.
		const update = AsyncResource.bind((result: SingleResult) => {
			call.results[index] = {
				...result,
				shortId: identity.shortId,
				parentSessionId: identity.parentSessionId,
				round: identity.round,
				...(controller.signal.aborted ? { status: "cancelling" } : {}),
			};
			if (result.artifactPaths.jsonlPath && !existsSync(result.artifactPaths.jsonlPath))
				call.results[index].artifactPaths = {};
			this.persist(call, ctx);
		});
		try {
			this.persist(call, ctx);
			const result = await runSubagent(this.deps, {
				...input,
				parent: this.parent(ctx),
				cwd: ctx.cwd,
				projectTrusted: ctx.isProjectTrusted(),
				model: ctx.model,
				batchIndex: call.results.length > 1 ? index + 1 : undefined,
				signal: controller.signal,
				onProgress: update,
			});
			call.results[index] = {
				...result,
				shortId: identity.shortId,
				parentSessionId: identity.parentSessionId,
				round: identity.round,
			};
		} catch (error) {
			call.results[index] = {
				...(call.results[index] as SingleResult),
				status: controller.signal.aborted ? "aborted" : "failed",
				exitCode: 1,
				error: error instanceof Error ? error.message : String(error),
			};
		} finally {
			this.executions.delete(identity.shortId);
			this.running--;
			try {
				this.persist(call, ctx);
			} catch (error) {
				this.deps.onError(error);
			}
			execution.complete();
			this.drain();
		}
	}

	async cancel(ctx: ExtensionContext, shortId: string): Promise<SubagentRunData[]> {
		this.inspect(ctx, shortId);
		const execution = this.executions.get(shortId);
		if (execution) await this.stopExecution(execution);
		return this.inspect(ctx, shortId);
	}
	private async stopExecution(execution: Execution): Promise<void> {
		const { call, index, ctx, controller } = execution;
		controller.abort();
		const queued = call.results[index]?.status === "queued";
		call.results[index] = {
			...(call.results[index] as SingleResult),
			status: queued ? "aborted" : "cancelling",
			exitCode: 1,
		};
		if (queued) {
			const id = call.results[index]?.shortId;
			if (id) this.executions.delete(id);
			execution.complete();
		}
		try {
			this.persist(call, ctx);
		} finally {
			await execution.completion;
		}
	}
	async stopAll(): Promise<void> {
		const results = await Promise.allSettled(
			[...this.executions.values()].map((execution) => this.stopExecution(execution)),
		);
		const failures = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []));
		if (failures.length) throw new AggregateError(failures, "Subagent cleanup did not complete cleanly");
	}
	shutdown(): Promise<void> {
		this.closing = true;
		this.shutdownPromise ??= this.stopAll().finally(() => {
			this.closed = true;
		});
		return this.shutdownPromise;
	}
	dispose(): void {
		void this.shutdown().catch(this.deps.onError);
	}
}
