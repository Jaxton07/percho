import { AsyncResource } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import type {
	AgentActivityOutcome,
	AgentSession,
	BoundaryResult,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
	extractSubagentRuns,
	isActiveSubagent,
	type SubagentRunData,
	UI_RESULT_CUSTOM_TYPE,
	UI_RESULT_VERSION,
	type UiResult,
	uiResultHistory,
} from "@percho/shared";
import type {
	AutomaticDelivery,
	DeliveryContext,
	DeliveryResult,
	DeliverySource,
} from "../../session/automatic-delivery";
import { CurrentUiResults } from "../../session/current-ui-results";
import { readSessionIdentitySync } from "../../session/session-header";
import { confirmProjectAgents, discoverAgents, findAgent, type SubagentDefinition } from "./agents";
import { diagnosticText } from "./observation";
import { type SubagentReportRef, SubagentReports, subagentReportKey } from "./reports";
import { type RunSubagentDeps, runSubagent, type SingleResult, type SubagentInputMessage } from "./runner";
import { subagentLoadout } from "./tool-names";

type Source = Pick<UiResult, "sourceEntryId" | "rootToolCallId" | "toolCallId" | "order">;
type PreparedTask = { agent: SubagentDefinition; title: string; task: string };
type Call = { source: Source; results: SingleResult[]; lastCheckpoint?: number };
type Execution = {
	call: Call;
	index: number;
	input: PreparedTask;
	ctx: ExtensionContext;
	controller: AbortController;
	completion: Promise<void>;
	complete: () => void;
	terminal?: SingleResult;
	generation: number;
	sessionFile?: string;
	message?: SubagentInputMessage;
	send?: (message: SubagentInputMessage) => Promise<void>;
};

/** One writable parent owns one scheduler. Durable facts live only in that parent's SDK entries. */
export class SubagentGroup {
	private readonly currentResults = new CurrentUiResults();
	private readonly sources = new Map<string, Source>();
	private readonly executions = new Map<string, Execution>();
	private running = 0;
	private parentId?: string;
	private closed = false;
	private closing = false;
	private stopGeneration = 0;
	private readonly targetStops = new Map<string, number>();
	private shutdownPromise?: Promise<void>;
	private append?: (type: string, data: unknown) => void;
	private reports?: SubagentReports;
	private boundParent?: AgentSession;
	private sourceFile?: { path: string; dev: bigint; ino: bigint };
	private directory?: { cwd: string; dev: bigint; ino: bigint };
	private readonly pendingReturns = new Map<string, SubagentReportRef>();
	private handlingReport = false;
	private returnPaused = false;
	private publishedPending = false;
	private readonly returnSource: DeliverySource = {
		pending: () => this.hasPendingReturn(),
		attempt: (context) => this.returnReports(context),
		onError: (error) => {
			this.pauseReturn("unavailable", [...this.pendingReturns.values()], error);
			this.reportError(error);
		},
	};
	async bindSession(parent: AgentSession): Promise<void> {
		this.boundParent = parent;
		this.parentId = parent.sessionId;
		this.reports = new SubagentReports(parent, {
			append: (type, data) => {
				if (!this.append) throw new Error("Subagent persistence host is unavailable");
				this.append(type, data);
			},
			epoch: () => this.stopGeneration,
			onDelivered: () => this.reconcileReportPending(),
			onUndelivered: (refs) => {
				this.pauseReturn("filtered", refs);
			},
			valid: (ref) =>
				this.snapshots(parent).some(
					(record) =>
						record.data.sourceEntryId === ref.sourceEntryId &&
						record.data.toolCallId === ref.toolCallId &&
						record.data.payload.kind === "subagent" &&
						record.data.payload.runs.some(
							(run) =>
								run.shortId === ref.shortId &&
								run.childSessionId === ref.childSessionId &&
								(run.round ?? 0) >= ref.round,
						),
				),
		});
		const transform = parent.agent.transformContext;
		parent.agent.transformContext = async (messages, signal) => {
			const result = transform ? await transform(messages, signal) : messages;
			return signal?.aborted || this.closed ? result : (this.reports?.observe(result) ?? result);
		};
		this.reports.installStreamObserver(await this.deps.getModelRuntime());
	}
	bindHost(append: (type: string, data: unknown) => void): void {
		this.append = (type, data) => {
			this.checkSourceFile();
			append(type, data);
		};
	}
	clearSources(): void {
		this.sources.clear();
	}
	constructor(
		private readonly deps: RunSubagentDeps & {
			delivery: AutomaticDelivery;
			parent: (sessionId: string) => AgentSession;
			availability?: (session: AgentSession) => "ready" | "busy" | "paused";
			onReturnBlocked?: (sessionId: string) => void;
			onSnapshot?: (sessionId: string, runs: SubagentRunData[]) => void;
			onReportPending?: (sessionId: string, pending: boolean) => void;
			onError: (error: unknown) => void;
		},
	) {}
	private reportError(error: unknown): void {
		this.deps.onError(
			new Error(diagnosticText(error instanceof Error ? error.message : String(error), 1000).text),
		);
	}

	private stageReturn(execution: Execution): void {
		if (this.closing || execution.generation !== this.stopGeneration || !execution.terminal) return;
		const run = extractSubagentRuns({ results: [execution.terminal] })?.[0];
		if (!run?.shortId || !run.round) return;
		const ref: SubagentReportRef = {
			shortId: run.shortId,
			round: run.round,
			childSessionId: run.childSessionId,
			sourceEntryId: execution.call.source.sourceEntryId,
			toolCallId: execution.call.source.toolCallId,
		};
		this.pendingReturns.set(subagentReportKey(ref), ref);
		this.reconcileReportPending();
	}
	private notifyReturn(): void {
		if (this.parentId) this.deps.delivery.notify(this.parentId, this.returnSource);
	}
	private hasPendingReturn(): boolean {
		if (this.closing || this.returnPaused || !this.boundParent || this.pendingReturns.size === 0)
			return false;
		const delivered = this.reports?.delivered();
		return [...this.pendingReturns.keys()].some((key) => !delivered?.has(key));
	}
	/** Publish only changes to the live fact, including delivery recorded by the stream observer. */
	reconcileReportPending(): void {
		const pending = this.hasPendingReturn();
		if (pending === this.publishedPending) return;
		this.publishedPending = pending;
		if (this.parentId) this.deps.onReportPending?.(this.parentId, pending);
	}
	private pauseReturn(reason: "filtered" | "unavailable", refs: SubagentReportRef[], error?: unknown): void {
		if (this.returnPaused || this.closing) return;
		this.returnPaused = true;
		this.reconcileReportPending();
		if (this.parentId) this.deps.delivery.cancel(this.parentId, this.returnSource);
		this.reports?.clearPending();
		if (this.parentId) this.deps.onReturnBlocked?.(this.parentId);
		try {
			this.append?.("percho-subagent-return-paused", {
				version: 1,
				reason,
				refs,
				timestamp: Date.now(),
				...(error
					? { error: diagnosticText(error instanceof Error ? error.message : String(error), 1000).text }
					: {}),
			});
		} catch (failure) {
			this.reportError(failure);
		}
	}
	private canReturn(parent: AgentSession): boolean {
		if (
			this.closing ||
			this.returnPaused ||
			(this.deps.availability && this.deps.availability(parent) !== "ready") ||
			!this.directory
		)
			return false;
		const directory = statSync(this.directory.cwd, { bigint: true });
		if (
			!directory.isDirectory() ||
			directory.dev !== this.directory.dev ||
			directory.ino !== this.directory.ino
		)
			throw new Error("Delegation project directory identity changed");
		this.checkSourceFile();
		return true;
	}
	private returnItems(parent: AgentSession) {
		const delivered = this.reports?.delivered();
		for (const ref of this.pendingReturns.values())
			if (delivered?.has(subagentReportKey(ref))) this.pendingReturns.delete(subagentReportKey(ref));
		if (!this.pendingReturns.size) {
			this.reconcileReportPending();
			return [];
		}
		const owned = this.snapshots(parent);
		let records: UiResult[] | undefined;
		const items = [...this.pendingReturns.values()]
			.sort((a, b) => Number(a.shortId.slice(1)) - Number(b.shortId.slice(1)) || a.round - b.round)
			.flatMap((ref) => {
				const current = owned.find(
					(record) =>
						record.data.sourceEntryId === ref.sourceEntryId && record.data.toolCallId === ref.toolCallId,
				)?.data;
				if (current?.payload.kind !== "subagent") return [];
				const matches = (run: SubagentRunData) =>
					run.shortId === ref.shortId &&
					run.round === ref.round &&
					run.childSessionId === ref.childSessionId &&
					run.parentSessionId === parent.sessionId &&
					!isActiveSubagent(run.status);
				const latest = current.payload.runs.find(matches);
				if (latest) return [{ run: latest, ref }];
				// Only an older pending round needs a historical lookup; current facts are already authenticated.
				records ??= uiResultHistory(parent.sessionManager.getBranch())
					.map((record) => record.data)
					.reverse();
				const run = records
					.flatMap((record) =>
						record?.sourceEntryId === ref.sourceEntryId &&
						record.toolCallId === ref.toolCallId &&
						record.payload.kind === "subagent"
							? record.payload.runs
							: [],
					)
					.find(matches);
				return run ? [{ run, ref }] : [];
			});
		// A report no longer in the authenticated branch cannot hold the parent open.
		const deliverable = new Set(items.map(({ ref }) => subagentReportKey(ref)));
		for (const key of this.pendingReturns.keys()) if (!deliverable.has(key)) this.pendingReturns.delete(key);
		this.reconcileReportPending();
		return items;
	}
	atBoundary(outcome: AgentActivityOutcome): BoundaryResult | undefined {
		const parent = this.boundParent;
		if (outcome !== "completed" || !parent || !this.reports || !this.canReturn(parent)) return;
		const message = this.reports.prepare(this.returnItems(parent), "automatic");
		if (message) return { entries: [{ type: "custom_message", ...message }], continue: true };
	}
	parentSettled(aborted: boolean): void {
		const last = this.boundParent?.messages.findLast((message) => message.role === "assistant");
		if (aborted || last?.stopReason === "error") {
			if (!aborted && this.handlingReport) {
				this.pauseReturn("unavailable", [...this.pendingReturns.values()], last?.errorMessage);
				return;
			}
			this.returnPaused = true;
			this.reconcileReportPending();
			if (this.parentId) this.deps.delivery.cancel(this.parentId, this.returnSource);
			this.reports?.clearPending();
			return;
		}
		this.notifyReturn();
	}
	resumeParent(): void {
		this.returnPaused = false;
		this.reconcileReportPending();
		this.notifyReturn();
	}
	private async returnReports(context: DeliveryContext): Promise<DeliveryResult> {
		const parent = this.boundParent;
		const reports = this.reports;
		if (!parent || !reports || !context.valid()) return "done";
		if (!parent.isIdle || this.deps.availability?.(parent) === "busy") return "busy";
		if (!this.canReturn(parent)) {
			this.returnPaused = true;
			this.reconcileReportPending();
			return "paused";
		}
		const items = this.returnItems(parent);
		if (!items.length) return "done";
		const work = context.start(parent, () => {
			this.handlingReport = true;
			return reports.queue(items, "automatic");
		});
		if (!work) return "busy";
		try {
			await work;
			if (!context.valid()) return "done";
			const delivered = reports.delivered();
			for (const ref of this.pendingReturns.values())
				if (delivered.has(subagentReportKey(ref))) this.pendingReturns.delete(subagentReportKey(ref));
			this.reconcileReportPending();
			if (items.some((item) => !delivered.has(subagentReportKey(item.ref))))
				this.pauseReturn(
					"unavailable",
					items.map((item) => item.ref),
				);
		} finally {
			this.handlingReport = false;
		}
		return "done";
	}

	/** Source authentication and nesting are owned by the existing UI-result extension. */
	noteCall(source: Source, append: (type: string, data: unknown) => void): void {
		this.bindHost(append);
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
	private checkedParent(ctx: ExtensionContext): AgentSession {
		const parent = this.parent(ctx);
		this.deps.checkParent?.(parent);
		this.captureDirectory(ctx.cwd);
		this.checkSourceFile();
		return parent;
	}
	private checkSourceFile(): void {
		const parent = this.boundParent ?? (this.parentId ? this.deps.parent(this.parentId) : undefined),
			path = parent?.sessionFile;
		if (!parent || !path) throw new Error("Subagent parent source is unavailable");
		const identity = readSessionIdentitySync(path);
		if (
			identity.sessionId !== parent.sessionId ||
			identity.cwd !== parent.sessionManager.getCwd() ||
			(this.sourceFile &&
				(this.sourceFile.path !== path ||
					this.sourceFile.dev !== identity.dev ||
					this.sourceFile.ino !== identity.ino))
		)
			throw new Error("Subagent parent source identity changed");
		this.sourceFile = { path, dev: identity.dev, ino: identity.ino };
	}

	private snapshots(parent: AgentSession) {
		return this.currentResults
			.read(parent.sessionManager)
			.filter(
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
				? record.data.payload.runs.map((run) => this.restoreRun(run))
				: [],
		);
	}
	private restoreRun(run: SubagentRunData): SubagentRunData {
		const execution = run.shortId ? this.executions.get(run.shortId) : undefined;
		const live = execution?.call.results[execution.index];
		if (live && live.round === run.round && isActiveSubagent(run.status)) {
			return extractSubagentRuns({ results: [live] })?.[0] ?? run;
		}
		return isActiveSubagent(run.status)
			? { ...run, status: "interrupted", error: "Execution was interrupted; not resumed automatically" }
			: run;
	}

	inspect(ctx: ExtensionContext, shortId?: string, round?: number): SubagentRunData[] {
		if (round !== undefined && !shortId) throw new Error("Reading a round requires a delegation id");
		const runs = this.list(ctx);
		if (shortId === undefined) return runs;
		const run = runs.find((run) => run.shortId === shortId);
		if (!run)
			throw new Error(
				`Unknown subagent ${/^A[1-9]\d*$/.test(shortId) ? shortId : "id"} in this parent and branch. Use subagent_status without id to list available tasks.`,
			);
		if (round !== undefined && round !== run.round) {
			const parent = this.parent(ctx);
			const source = this.snapshots(parent).find(
				(record) =>
					record.data.payload.kind === "subagent" &&
					record.data.payload.runs.some((item) => item.shortId === shortId),
			);
			const history = source
				? uiResultHistory(parent.sessionManager.getBranch())
						.filter(
							(record) =>
								record.data.sourceEntryId === source.data.sourceEntryId &&
								record.data.toolCallId === source.data.toolCallId,
						)
						.flatMap((record) =>
							record.data.payload.kind === "subagent"
								? record.data.payload.runs.filter(
										(item) =>
											item.parentSessionId === parent.sessionId &&
											item.shortId === shortId &&
											item.round === round,
									)
								: [],
						)
				: [];
			const saved = history.findLast((item) => !isActiveSubagent(item.status)) ?? history.at(-1);
			if (!saved)
				throw new Error(
					`Unknown subagent ${shortId} round ${round} in this parent and branch. Check the current round with subagent_status by id.`,
				);
			return [this.restoreRun(saved)];
		}
		return [run];
	}

	async wait(
		ctx: ExtensionContext,
		ids: string[],
		mode: "any" | "all",
		timeoutMs: number,
		signal?: AbortSignal,
	) {
		if (signal?.aborted) throw new Error("Subagent wait cancelled");
		const targets = [...new Set(ids)].map((id) => this.inspect(ctx, id)[0] as SubagentRunData);
		const finished = new Map<string, SubagentRunData>();
		const watches = targets.map((target) => {
			const execution = this.executions.get(target.shortId as string);
			if (!execution) {
				finished.set(target.shortId as string, target);
				return Promise.resolve();
			}
			return execution.completion.then(() => {
				const run = execution.terminal && extractSubagentRuns({ results: [execution.terminal] })?.[0];
				if (!run) throw new Error("Subagent ended without a readable terminal fact");
				finished.set(target.shortId as string, run);
			});
		});
		let timedOut = false;
		const enough = () => (mode === "all" ? finished.size === targets.length : finished.size > 0);
		if (!enough()) {
			let timer: ReturnType<typeof setTimeout> | undefined;
			let abort: (() => void) | undefined;
			try {
				await Promise.race([
					mode === "all" ? Promise.all(watches) : Promise.race(watches),
					new Promise<void>((resolve, reject) => {
						timer = setTimeout(() => {
							timedOut = true;
							resolve();
						}, timeoutMs);
						abort = () => reject(new Error("Subagent wait cancelled"));
						signal?.addEventListener("abort", abort, { once: true });
						if (signal?.aborted) abort();
					}),
				]);
			} finally {
				if (timer) clearTimeout(timer);
				if (abort) signal?.removeEventListener("abort", abort);
			}
		}
		if (signal?.aborted) throw new Error("Subagent wait cancelled");
		const result = {
			completed: targets.flatMap((target) =>
				finished.has(target.shortId as string)
					? [finished.get(target.shortId as string) as SubagentRunData]
					: [],
			),
			pending: targets.flatMap((target) =>
				finished.has(target.shortId as string) ? [] : this.inspect(ctx, target.shortId),
			),
			timedOut: timedOut && !enough(),
		};
		if (result.completed.length) {
			if (!this.reports) throw new Error("Subagent report host is unavailable");
			const parent = this.parent(ctx);
			await this.reports.queue(
				result.completed.map((run) => {
					const record = this.snapshots(parent).find(
						(record) =>
							record.data.payload.kind === "subagent" &&
							record.data.payload.runs.some((item) => item.shortId === run.shortId),
					);
					if (!record || !run.shortId || !run.round)
						throw new Error("Subagent report source is no longer current");
					const ref: SubagentReportRef = {
						shortId: run.shortId,
						round: run.round,
						childSessionId: run.childSessionId,
						sourceEntryId: record.data.sourceEntryId,
						toolCallId: record.data.toolCallId,
					};
					return { run, ref };
				}),
				"wait",
			);
		}
		return result;
	}

	async send(ctx: ExtensionContext, shortId: string, text: string) {
		if (this.closing) throw new Error("Subagent parent is closing");
		const stopGeneration = this.stopGeneration;
		const targetStop = this.targetStops.get(shortId);
		const parent = this.checkedParent(ctx);
		const run = this.inspect(ctx, shortId)[0];
		if (!run?.round || !run.title) throw new Error("Subagent has no resumable identity");
		if (run.status === "cancelling")
			throw new Error(
				`${shortId}: message not accepted. Wait for interruption cleanup before considering an explicit continuation.`,
			);
		const active = this.executions.get(shortId);
		const message: SubagentInputMessage = {
			receiptId: randomUUID(),
			parentSessionId: parent.sessionId,
			shortId,
			round: active ? run.round : run.round + 1,
			text,
		};
		if (active) {
			if (!active.send)
				throw new Error(
					`${shortId}: message not accepted. The task has not started. Wait until running before steering.`,
				);
			await active.send(message);
		} else {
			if (!run.sessionFile || !existsSync(run.sessionFile))
				throw new Error(
					`${shortId}: Saved child context is unavailable; not restarted. Check prior changes before considering a replacement.`,
				);
			const record = this.snapshots(parent).find(
				(record) =>
					record.data.payload.kind === "subagent" &&
					record.data.payload.runs.some((item) => item.shortId === shortId),
			);
			if (record?.data.payload.kind !== "subagent") throw new Error("Subagent source is unavailable");
			const agents = await discoverAgents(ctx.cwd, { projectTrusted: ctx.isProjectTrusted() });
			const agent = findAgent(agents, run.agent);
			await confirmProjectAgents(ctx, true, [agent]);
			// A prior await may have raced another send or cancellation. Do not create two prompts.
			if (
				this.closing ||
				this.stopGeneration !== stopGeneration ||
				this.targetStops.get(shortId) !== targetStop ||
				this.executions.has(shortId) ||
				this.inspect(ctx, shortId)[0]?.round !== run.round ||
				this.inspect(ctx, shortId)[0]?.status !== run.status
			)
				throw new Error(
					`${shortId}: state changed before continuation was accepted. Check subagent_status before deciding whether to send again.`,
				);
			// Reuse the current call object when a sibling still writes its snapshot.
			const sibling = [...this.executions.values()].find(
				(execution) =>
					execution.call.source.sourceEntryId === record.data.sourceEntryId &&
					execution.call.source.toolCallId === record.data.toolCallId,
			);
			const call: Call = sibling?.call ?? {
				source: record.data,
				results: record.data.payload.runs.map((item) => this.savedResult(item)),
			};
			const index = call.results.findIndex((item) => item.shortId === shortId);
			const previous = call.results[index] as SingleResult;
			call.results[index] = {
				...this.savedResult(run),
				round: message.round,
				status: "queued",
				cancellation: undefined,
				content: undefined,
				error: undefined,
				summary: undefined,
				model: undefined,
				thinkingLevel: undefined,
				activity: undefined,
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, totalTokens: { tokens: 0 } },
				...subagentLoadout(parent, agent, this.deps.getPermissionMode?.()),
				exitCode: -1,
			};
			const execution: Execution = {
				...this.prepareExecution(call, index, { agent, title: run.title, task: run.task ?? "" }, ctx),
				sessionFile: run.sessionFile,
				message,
			};
			this.executions.set(shortId, execution);
			try {
				this.persist(call, ctx);
			} catch (error) {
				this.executions.delete(shortId);
				call.results[index] = previous;
				throw error;
			}
			queueMicrotask(() => this.drain());
		}
		return {
			id: shortId,
			round: message.round,
			receiptId: message.receiptId,
			delivery: "accepted",
			mode: active ? "steer" : "continue",
		};
	}

	private savedResult(run: SubagentRunData): SingleResult {
		return {
			...run,
			task: run.task ?? "",
			content: run.report,
			exitCode: run.exitCode ?? -1,
			artifactPaths: { jsonlPath: run.sessionFile },
			usage: {
				input: run.usage?.input ?? 0,
				output: run.usage?.output ?? 0,
				cacheRead: run.usage?.cacheRead ?? 0,
				cacheWrite: run.usage?.cacheWrite ?? 0,
				cost: run.usage?.estimatedCostUsd ?? 0,
				totalTokens: { tokens: run.tokens ?? 0 },
			},
		};
	}

	private prepareExecution(call: Call, index: number, input: PreparedTask, ctx: ExtensionContext): Execution {
		let complete!: () => void;
		const completion = new Promise<void>((done) => {
			complete = done;
		});
		return {
			call,
			index,
			input,
			ctx,
			controller: new AbortController(),
			completion,
			complete,
			generation: this.stopGeneration,
		};
	}

	private persist(call: Call, ctx: ExtensionContext): void {
		const parent = this.parent(ctx);
		if (!this.currentResults.hasSource(parent.sessionManager, call.source.sourceEntryId))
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
		call.lastCheckpoint = performance.now();
		this.deps.onSnapshot?.(parent.sessionId, this.list(ctx));
	}

	accept(ctx: ExtensionContext, callId: string, tasks: PreparedTask[]): SingleResult[] {
		if (this.closing) throw new Error("Subagent parent is closing");
		const parent = this.checkedParent(ctx);
		const source = this.sources.get(callId);
		if (!source) throw new Error("Subagent call has no authenticated SDK source");
		const previous = this.snapshots(parent).find(
			(record) => record.data.sourceEntryId === source.sourceEntryId && record.data.toolCallId === callId,
		);
		if (previous?.data.payload.kind === "subagent")
			return previous.data.payload.runs.map((run) => this.savedResult(run));
		const ids = uiResultHistory(parent.sessionManager.getEntries()).flatMap(({ data }) => {
			return data.payload.kind === "subagent"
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
				...subagentLoadout(parent, task.agent, this.deps.getPermissionMode?.()),
				status: "queued",
				exitCode: -1,
				index: tasks.length > 1 ? index + 1 : undefined,
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, totalTokens: { tokens: 0 } },
				artifactPaths: {},
			})),
		};
		for (const [index, input] of tasks.entries()) {
			const result = call.results[index];
			if (!result?.shortId) throw new Error("Missing subagent slot");
			this.executions.set(result.shortId, this.prepareExecution(call, index, input, ctx));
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
	private captureDirectory(cwd: string): void {
		const directory = statSync(cwd, { bigint: true });
		if (
			this.directory &&
			(this.directory.cwd !== cwd ||
				this.directory.dev !== directory.dev ||
				this.directory.ino !== directory.ino)
		)
			throw new Error("Delegation project directory identity changed");
		this.directory = { cwd, dev: directory.dev, ino: directory.ino };
	}

	/** A report being consumed by the current parent run isn't pending work. */
	awaitingReports(): boolean {
		return this.executions.size > 0 || this.hasPendingReturn();
	}

	hasActive(): boolean {
		return (
			this.executions.size > 0 ||
			this.handlingReport ||
			(this.hasPendingReturn() &&
				!!(this.parentId && this.deps.delivery.status(this.parentId, this.returnSource)))
		);
	}

	private drain(): void {
		if (this.closing) return;
		for (const execution of this.executions.values()) {
			if (this.running >= 5) break;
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
			const previous = call.results[index];
			call.results[index] = {
				...result,
				shortId: identity.shortId,
				parentSessionId: identity.parentSessionId,
				round: identity.round,
				...(controller.signal.aborted ? { status: "cancelling" } : {}),
			};
			if (result.artifactPaths.jsonlPath && !existsSync(result.artifactPaths.jsonlPath))
				call.results[index].artifactPaths = {};
			try {
				// A progress event updates the live view immediately. Durable checkpoints are
				// shared across siblings; status, child identity and first readable file never wait.
				const next = call.results[index];
				if (
					call.lastCheckpoint === undefined ||
					performance.now() - call.lastCheckpoint >= 5000 ||
					previous?.status !== next.status ||
					previous?.childSessionId !== next.childSessionId ||
					previous?.artifactPaths.jsonlPath !== next.artifactPaths.jsonlPath
				) {
					this.persist(call, ctx);
				} else {
					const parent = this.parent(ctx);
					this.deps.onSnapshot?.(parent.sessionId, this.snapshot(parent));
				}
			} catch (error) {
				// Parent fact failures must not interrupt the child's own SDK message persistence.
				this.reportError(error);
			}
		});
		try {
			this.persist(call, ctx);
			const parent = this.checkedParent(ctx);
			const result = await runSubagent(this.deps, {
				...input,
				checkToolCall: (name) => {
					controller.signal.throwIfAborted();
					const owner = this.checkedParent(ctx);
					if (!this.currentResults.hasSource(owner.sessionManager, call.source.sourceEntryId))
						throw new Error("Subagent source branch is no longer current");
					if (![...owner.getActiveToolNames(), ...owner.getCallableToolNames()].includes(name))
						throw new Error(`Parent no longer allows tool ${name}`);
				},
				sessionFile: execution.sessionFile,
				childSessionId: identity.childSessionId,
				message: execution.message,
				onReady: (send) => {
					execution.send = send;
				},
				parent,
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
			execution.terminal = structuredClone(call.results[index]);
			this.stageReturn(execution);
			try {
				this.persist(call, ctx);
			} catch (error) {
				this.reportError(error);
			}
			this.notifyReturn();
			execution.complete();
			this.drain();
		}
	}

	async cancel(ctx: ExtensionContext, shortId: string) {
		const current = this.inspect(ctx, shortId);
		this.targetStops.set(shortId, (this.targetStops.get(shortId) ?? 0) + 1);
		const execution = this.executions.get(shortId);
		if (!execution) return { runs: current, outcome: "already-ended" };
		const target = execution.call.results[execution.index] as SingleResult;
		const before = target.status;
		if (before === "cancelling") await execution.completion;
		else await this.stopExecution(execution);
		// A continuation can be accepted once cleanup settles. Keep this receipt on its original round.
		const runs = this.inspect(ctx, shortId, target.round);
		const stopped = runs[0]?.status === "aborted";
		return {
			runs,
			outcome: !stopped
				? "already-ended"
				: before === "queued"
					? "withdrawn"
					: before === "cancelling"
						? "already-stopping"
						: "stopped",
		};
	}
	private async stopExecution(execution: Execution): Promise<void> {
		const { call, index, ctx, controller } = execution;
		controller.abort();
		const queued = call.results[index]?.status === "queued";
		call.results[index] = {
			...(call.results[index] as SingleResult),
			status: queued ? "aborted" : "cancelling",
			cancellation: "parent",
			exitCode: 1,
		};
		if (queued) {
			const id = call.results[index]?.shortId;
			if (id) this.executions.delete(id);
			execution.terminal = structuredClone(call.results[index]);
			this.stageReturn(execution);
			execution.complete();
		}
		try {
			this.persist(call, ctx);
			if (queued) this.notifyReturn();
		} finally {
			await execution.completion;
		}
	}
	async stopAll(): Promise<void> {
		this.stopGeneration++;
		if (this.parentId) this.deps.delivery.cancel(this.parentId, this.returnSource);
		this.pendingReturns.clear();
		this.reconcileReportPending();
		this.reports?.clearPending();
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
			this.currentResults.clear();
		});
		return this.shutdownPromise;
	}
	dispose(): void {
		void this.shutdown().catch((error) => this.reportError(error));
	}
}
