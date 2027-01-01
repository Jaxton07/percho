import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { MemoryCommand, MemoryPreview, MemoryRange, MemorySnapshot } from "@percho/shared";
import {
	isThinkingLevel,
	MEMORY_QUERY_TIMEOUT_MINUTES,
	type MemorySource,
	type MemoryTask,
} from "@percho/shared";
import { JsonStore } from "../json-store";
import type { MemoryHost, MemoryState } from "./contracts";
import { approvalKeys, candidates, evidenceTools, history, redact } from "./evidence";
import { keeperModel, ModelUnavailable, QueryResponseError, runKeeper } from "./keeper";
import { memoryLog } from "./log";
import { initialize } from "./repository";
import { digest, ensureGit, snapshot, watchDocuments } from "./versions";

export class MemoryService {
	private readonly store: JsonStore<MemoryState>;
	private git = false;
	private scheduling = false;
	schedulerReady() {
		this.scheduling = true;
		this.pump();
	}
	async source(id: string) {
		const source = this.state.tasks.find((t) => t.id === id)?.source;
		if (!source) return null;
		try {
			const meta = (await this.host.list()).find((s) => s.sessionId === source.sessionId);
			if (!meta) return null;
			return (
				(await history(this.host, meta)).find((m) => m.id === source.entryId && m.role === "user")?.text ??
				null
			);
		} catch {
			return null;
		}
	}
	private state!: MemoryState;
	async log(id: string) {
		if (!this.state.tasks.some((t) => t.attempts.some((a) => a.sessionId === id)))
			throw new Error("Unknown attempt");
		return memoryLog(this.host.agentDir, id);
	}
	constructor(readonly host: MemoryHost) {
		this.store = new JsonStore<MemoryState>({
			path: join(host.agentDir, "memory-state", "tasks.json"),
			mode: 0o600,
			durable: true,
			parse: parseMemory,
			defaultValue: () => ({ settings: { enabled: false }, periods: [], tasks: [], processed: [] }),
		});
	}
	async start() {
		this.state = await this.store.readStrict();
		if (this.enabled) this.git = await ensureGit(this.host.directory);
		if (this.state.tasks.some((t) => t.status === "running" || t.status === "queued")) {
			await this.update((d) => {
				for (const t of d.tasks) {
					if (t.status !== "running" && t.status !== "queued") continue;
					if (t.kind === "query") t.status = "interrupted";
					else if (t.id === d.pendingVersion?.id) t.status = "queued";
					else if (t.status === "running") {
						t.status = "paused";
						t.error = "Interrupted. Check existing changes before retrying.";
					}
				}
			});
		}
		this.pump();
	}
	get enabled() {
		return this.state.settings.enabled;
	}
	snapshot(): MemorySnapshot {
		const { settings, tasks } = this.state;
		return structuredClone({ settings, tasks, directory: this.host.directory, git: this.git });
	}
	private async update(fn: (draft: MemoryState) => void) {
		this.state = await this.store.update((draft) => {
			fn(draft);
			if (!validConsentPeriods(draft.periods, draft.settings.enabled))
				throw new Error("Invalid consent periods");
		});
		this.host.changed();
	}
	async currentModel() {
		const { provider, id } = await keeperModel(this.host, this.state.settings);
		return { provider, modelId: id };
	}
	private pendingPreview?: { preview: MemoryPreview; keys: string[] };
	async preview(range: MemoryRange) {
		this.pendingPreview = undefined;
		if (!this.enabled || ![7, 30, "all"].includes(range)) throw new Error("Invalid history range");
		const to = Date.now();
		const model = await keeperModel(this.host, this.state.settings);
		const pages = await candidates(this.host, this.state, range === "all" ? 0 : to - range * 86400000, to);
		const from =
			range === "all"
				? pages.reduce((min, p) => p.messages.reduce((n, m) => Math.min(n, m.at), min), to)
				: to - range * 86400000;
		const preview = { range, from, to, count: pages.length, model: `${model.provider}/${model.id}` };
		this.pendingPreview = { preview, keys: approvalKeys(pages) };
		return { ...preview };
	}
	private stopping = false;
	private live = new Map<string, { controller: AbortController; write: boolean; result: Promise<void> }>();
	async stop() {
		this.stopping = true;
		for (const run of this.live.values()) run.controller.abort();
		await Promise.allSettled([...this.live.values()].map((run) => run.result));
	}
	async submit(
		input:
			| { kind: "save" | "query"; content: string; source: MemorySource }
			| { kind: "consolidate"; runId?: string }
			| {
					kind: "backfill";
					from: number;
					to: number;
					model: NonNullable<MemoryTask["approvedModel"]>;
					keys: string[];
			  },
	) {
		const { kind } = input;
		const source = "source" in input ? input.source : undefined;
		const runId = input.kind === "consolidate" ? input.runId : undefined;
		const approval = input.kind === "backfill" ? input : undefined;
		const id = randomUUID();
		let job: MemoryTask = {
			approvedModel: approval?.model,
			id,
			createdAt: Date.now(),
			status: "queued",
			kind,
			content: "content" in input ? redact(input.content) : undefined,
			source,
			runId,
			from: approval?.from,
			to: approval?.to ?? Date.now(),
			attempts: [],
			completed: 0,
			total: 0,
			changed: [],
		};
		await this.update((d) => {
			if (this.stopping || !d.settings.enabled) throw new Error("Memory disabled");
			const prior = d.tasks.find((t) =>
				runId
					? t.runId === runId
					: source &&
						t.source?.sessionId === source.sessionId &&
						t.source.callId === source.callId &&
						t.source.toolCallId === source.toolCallId,
			);
			if (prior) job = prior;
			else {
				d.tasks.push(job);
				if (approval) {
					d.approved ??= {};
					d.approved[job.id] = approval.keys;
				}
			}
		});
		this.pump();
		return job;
	}
	/** A query belongs to the requesting tool call. Writes continue independently. */
	async waitForQuery(id: string, signal?: AbortSignal) {
		const run = this.live.get(id);
		if (run) {
			const cancel = () => run.controller.abort();
			const timeout = new Error(`Memory query timed out after ${MEMORY_QUERY_TIMEOUT_MINUTES} minutes`);
			const timer = setTimeout(() => run.controller.abort(timeout), MEMORY_QUERY_TIMEOUT_MINUTES * 60_000);
			const abort = run.controller.signal;
			const interrupted = new Promise<void>((resolve) => {
				abort.addEventListener("abort", () => resolve(), { once: true });
			});
			signal?.addEventListener("abort", cancel, { once: true });
			try {
				if (signal?.aborted) cancel();
				if (!abort.aborted) await Promise.race([run.result, interrupted]);
				if (abort.aborted) {
					await this.update((d) => {
						const task = d.tasks.find((t) => t.id === id);
						if (!task || task.status === "done" || task.status === "failed") return;
						task.status = "interrupted";
						task.queryIssue = abort.reason === timeout ? "timeout" : "cancelled";
						task.error = abort.reason === timeout ? timeout.message : "Memory query cancelled";
						task.endedAt = Date.now();
					});
				}
			} finally {
				clearTimeout(timer);
				signal?.removeEventListener("abort", cancel);
			}
		}
		const task = this.state.tasks.find((t) => t.id === id);
		if (!task || task.status === "running" || task.status === "queued")
			throw new Error("Memory query unavailable");
		return task;
	}
	private pump() {
		if (!this.enabled || this.stopping) return;
		for (const task of this.state.tasks) {
			if ((task.runId && !this.scheduling) || task.status !== "queued" || this.live.has(task.id)) continue;
			const write = task.kind !== "query";
			if (write && [...this.live.values()].some((r) => r.write)) continue;
			const controller = new AbortController();
			const result = this.execute(task, controller.signal)
				.catch((error) => {
					this.stopping = true;
					console.error("Memory state persistence failed", error);
				})
				.finally(() => {
					this.live.delete(task.id);
					this.pump();
				});
			this.live.set(task.id, { controller, write, result });
		}
	}
	private async finishVersion() {
		const pending = this.state.pendingVersion;
		if (!pending) return;
		const owner = this.state.tasks.find((t) => t.id === pending.id);
		if (!owner) throw new Error("Unknown memory version owner");
		const cwd = this.host.directory;
		const files = Object.keys(pending.files);
		for (const file of files) {
			if ((await digest(join(cwd, file))) !== pending.files[file]) {
				// The original snapshot can no longer be attributed to the keeper. Preserve it for review.
				await this.update((d) => {
					const task = d.tasks.find((t) => t.id === pending.id);
					if (task) {
						task.status = "failed";
						task.error = `Pending memory version changed. Review ${file}`;
					}
					d.pendingVersion = undefined;
				});
				throw new Error(`Pending memory version changed. Review ${file}`);
			}
		}
		const commit = await snapshot(cwd, `Memory ${owner.kind} ${owner.id}`, files);
		await this.update((d) => {
			const job = d.tasks.find((t) => t.id === pending.id);
			if (job) {
				if (pending.confirmations?.length) recordProgress(d, job, pending.confirmations);
				if (d.approved) delete d.approved[job.id];
				job.commit = commit;
				job.status = "done";
				job.error = undefined;
				job.endedAt = Date.now();
			}
			d.pendingVersion = undefined;
			d.unfinished = [];
		});
	}
	private async execute(task: MemoryTask, signal: AbortSignal) {
		const patch = (fn: (t: MemoryTask) => void) =>
			this.update((d) => {
				const t = d.tasks.find((x) => x.id === task.id);
				if (t) {
					fn(t);
					if (t.status === "done" && d.approved) delete d.approved[t.id];
				}
			});
		let admitted = false;
		await patch((t) => {
			if (t.status === "queued" && !signal.aborted) {
				t.status = "running";
				admitted = true;
			}
		});
		if (!admitted) return;
		try {
			if (task.kind !== "query" && this.state.pendingVersion) {
				const retry = this.state.pendingVersion.id === task.id;
				await this.finishVersion();
				if (retry) {
					const finished = this.state.tasks.find((t) => t.id === task.id);
					if (finished) this.host.finished(finished);
					return;
				}
			}
			const batch = task.kind === "consolidate" || task.kind === "backfill";
			const pages = batch
				? await candidates(
						this.host,
						this.state,
						task.from,
						task.to ?? task.createdAt,
						task.kind === "backfill" ? (this.state.approved?.[task.id] ?? []) : undefined,
					)
				: [];
			const count = pages.reduce((n, p) => n + p.messages.length, 0);
			if (batch)
				await patch((t) => {
					t.total = t.completed + count;
				});
			const pending = new Map<string, string>();
			const confirm = async (keys: string[], outcome: string) => {
				signal.throwIfAborted();
				await this.update((d) => {
					const t = d.tasks.find((x) => x.id === task.id);
					if (t?.status !== "running") throw new Error("Task paused");
					recordProgress(
						d,
						t,
						keys.map((key) => [key, outcome]),
					);
				});
			};
			const cwd = this.host.directory;
			const write = task.kind !== "query";
			if (write) {
				this.git = await ensureGit(cwd);
				if (this.git) {
					if (this.state.unfinished?.length)
						await snapshot(cwd, "Review interrupted memory edits", this.state.unfinished);
					await snapshot(cwd, "User edits");
				}
				await this.update((d) => {
					d.unfinished = [];
				});
			}
			const watch = write
				? await watchDocuments(cwd, (path) =>
						this.update((d) => {
							if (!d.unfinished?.includes(path)) d.unfinished?.push(path);
						}),
					)
				: undefined;
			const evidence = evidenceTools(this.host, task, pages, async (keys, outcome) => {
				if ((await watch?.changes())?.length) {
					for (const key of keys) pending.set(key, outcome);
				} else await confirm(keys, outcome);
			});
			const summary =
				batch && !count
					? ""
					: await runKeeper(
							this.host,
							{ ...this.state.settings, model: task.approvedModel ?? this.state.settings.model },
							task,
							signal,
							evidence.tools,
							(attempt) =>
								patch((t) => {
									const previous = t.attempts.find((a) => a.sessionId === attempt.sessionId);
									if (previous) Object.assign(previous, attempt);
									else t.attempts.push(attempt);
								}),
							[...(watch ? [watch.extension] : []), ...(batch ? [evidence.review] : [])],
						);
			signal.throwIfAborted();
			const changed = (await watch?.changes()) ?? [];
			if (pending.size && !changed.length) throw new Error("Expected memory changes are missing");

			await patch((t) => {
				t.changed = [...new Set([...t.changed, ...changed])];
				t.summary = summary;
				if (t.kind === "query") t.readHistory = evidence.hasReadHistory();
				if (t.kind === "save")
					t.outcome = changed.length ? "written" : /^EXISTING\b/.test(summary) ? "existing" : "declined";
			});
			const progress = this.state.tasks.find((t) => t.id === task.id);
			if (progress && progress.completed + pending.size < progress.total) {
				if (pending.size) await confirm([...pending.keys()], [...new Set(pending.values())].join("\n"));
				throw new Error("Unconfirmed messages remain. Resume to process them.");
			}
			if (this.git && changed.length) {
				const files = Object.fromEntries(
					await Promise.all(changed.map(async (path) => [path, await digest(join(cwd, path))] as const)),
				);
				await this.update((d) => {
					d.pendingVersion = { id: task.id, files, confirmations: [...pending] };
				});
				await this.finishVersion();
			} else {
				if (pending.size) await confirm([...pending.keys()], [...new Set(pending.values())].join("\n"));
				if (write)
					await this.update((d) => {
						d.unfinished = [];
					});
				await patch((t) => {
					if (t.status !== "running") return;
					t.status = "done";
					t.summary = summary;
					t.error = undefined;
					t.endedAt = Date.now();
				});
			}
		} catch (error) {
			await patch((t) => {
				if (t.status !== "running") return;
				t.status = signal.aborted
					? task.kind === "query"
						? "interrupted"
						: "paused"
					: error instanceof ModelUnavailable && task.kind !== "query"
						? "paused"
						: "failed";
				if (task.kind === "query") {
					if (error instanceof QueryResponseError) t.queryIssue = error.issue;
					if (error instanceof ModelUnavailable) t.queryIssue = "unavailable";
				}
				t.error = redact(String(error));
				t.endedAt = Date.now();
			});
		}
		const finished = this.state.tasks.find((t) => t.id === task.id);
		if (finished && finished.kind !== "query") this.host.finished(finished);
	}
	async command(command: MemoryCommand) {
		if (this.stopping) throw new Error("Memory service unavailable");
		if (command.action === "enable") {
			await initialize(this.host.directory, !this.state.periods.length);
			if (!this.enabled) {
				this.git = await ensureGit(this.host.directory);
				if (this.git && !this.state.periods.length)
					await snapshot(this.host.directory, "Initialize personal memory");
			}
			await this.update((d) => {
				if (!d.settings.enabled) {
					// After a rollback, do not grant fresh consent to earlier timestamps.
					const from = d.periods.reduce(
						(start, period) => Math.max(start, period.to ?? period.from),
						Date.now(),
					);
					d.periods.push({ from });
				}
				d.settings.enabled = true;
			});
		} else if (command.action === "disable") {
			this.pendingPreview = undefined;
			await this.update((d) => {
				const current = d.periods.at(-1);
				// An empty interval closes consent without pretending it ever covered the rollback.
				if (current && d.settings.enabled) current.to = Math.max(current.from, Date.now());
				d.settings.enabled = false;
				for (const task of d.tasks)
					if (["queued", "running"].includes(task.status))
						task.status = task.kind === "query" ? "interrupted" : "paused";
			});
			for (const run of this.live.values()) run.controller.abort();
			for (const t of this.state.tasks) if (t.runId && t.status === "paused") this.host.finished(t);
		} else if (command.action === "configure") {
			this.pendingPreview = undefined;
			const { model, thinkingLevel } = command;
			if (!validModel(model) || (thinkingLevel !== undefined && !isThinkingLevel(thinkingLevel)))
				throw new Error("Invalid memory model");
			await this.update((d) => {
				d.settings = { enabled: d.settings.enabled, model, thinkingLevel };
			});
		} else if (command.action === "backfill") {
			const { preview, keys } = this.pendingPreview ?? {};
			if (!preview || !keys || !isDeepStrictEqual(command.preview, preview))
				throw new Error("Preview again before importing");
			const model = await keeperModel(this.host, this.state.settings);
			if (preview.model !== `${model.provider}/${model.id}`) throw new Error("Model changed. Preview again.");
			const pages = await candidates(this.host, this.state, preview.from, preview.to, keys);
			if (this.pendingPreview?.preview !== preview) throw new Error("Preview expired");
			this.pendingPreview = undefined;
			await this.submit({
				kind: "backfill",
				from: preview.from,
				to: preview.to,
				model: { provider: model.provider, modelId: model.id },
				keys: approvalKeys(pages),
			});
		} else if (command.action === "consolidate") {
			await this.submit({ kind: "consolidate" });
		} else if (command.action === "pause" || command.action === "resume" || command.action === "retry") {
			const pause = command.action === "pause";
			const approved = !pause && command.approvedModel;
			if (approved && !isDeepStrictEqual(approved, await this.currentModel()))
				throw new Error("Model changed. Confirm again before continuing.");
			await this.update((d) => {
				const t = d.tasks.find((t) => t.id === command.taskId);
				if (
					!d.settings.enabled ||
					!t ||
					t.kind === "query" ||
					!(pause ? ["queued", "running"] : ["failed", "paused", "interrupted"]).includes(t.status)
				)
					throw new Error("Action unavailable");
				if (approved) {
					if (t.kind !== "backfill") throw new Error("Model approval only applies to backfill");
					t.approvedModel = approved;
				}
				t.status = pause ? "paused" : "queued";
				t.endedAt = undefined;
			});
			if (pause) {
				this.live.get(command.taskId)?.controller.abort();
				const task = this.state.tasks.find((t) => t.id === command.taskId);
				if (task?.runId) this.host.finished(task);
			}
		} else throw new Error("Invalid memory command");
		this.pump();
		return this.snapshot();
	}
}

function recordProgress(d: MemoryState, t: MemoryTask, entries: [string, string][]) {
	const known = new Set(d.processed);
	const outcomes = new Set<string>();
	for (const [key, outcome] of entries)
		if (!known.has(key)) {
			known.add(key);
			d.processed.push(key);
			t.completed++;
			outcomes.add(redact(outcome).slice(0, 500));
		}
	if (outcomes.size) {
		t.outcomes ??= [];
		t.outcomes.push(...outcomes);
	}
}

function validConsentPeriods(periods: MemoryState["periods"], enabled: boolean) {
	return (
		Array.isArray(periods) &&
		periods.every(
			(w, i) =>
				Number.isFinite(w?.from) &&
				(w.to === undefined ? enabled && i === periods.length - 1 : Number.isFinite(w.to) && w.to >= w.from),
		) &&
		(!enabled || (!!periods.length && periods.at(-1)?.to === undefined))
	);
}

function parseMemory(raw: string): MemoryState {
	const state: MemoryState = JSON.parse(raw);
	const strings = (xs: unknown): xs is string[] =>
		Array.isArray(xs) && xs.every((x) => typeof x === "string");

	const path = (name: string) =>
		/\.md$/.test(name) &&
		!name.split(/[\\/]/).some((part) => !part || part.startsWith(".") || part.includes(":"));
	const settings = state?.settings,
		pending = state?.pendingVersion;
	if (
		typeof settings?.enabled !== "boolean" ||
		!validModel(settings.model) ||
		(settings.thinkingLevel !== undefined && !isThinkingLevel(settings.thinkingLevel)) ||
		!strings(state.processed) ||
		!validConsentPeriods(state.periods, settings.enabled) ||
		!Array.isArray(state.tasks) ||
		!state.tasks.every(
			(t) =>
				typeof t.id === "string" &&
				Number.isFinite(t.createdAt) &&
				Number.isInteger(t.total) &&
				Number.isInteger(t.completed) &&
				["query", "save", "consolidate", "backfill"].includes(t.kind) &&
				["running", "queued", "interrupted", "paused", "failed", "done"].includes(t.status) &&
				Array.isArray(t.attempts) &&
				t.attempts.every((a) => typeof a.sessionId === "string" && Number.isFinite(a.tokens)) &&
				strings(t.changed) &&
				validModel(t.approvedModel) &&
				(t.kind !== "backfill" || (t.approvedModel && Number.isFinite(t.from) && Number.isFinite(t.to))),
		) ||
		(state.unfinished !== undefined && (!strings(state.unfinished) || !state.unfinished.every(path))) ||
		(state.approved !== undefined && !Object.values(state.approved).every(strings)) ||
		(pending &&
			(!state.tasks.some((t) => t.id === pending.id) ||
				!Object.keys(pending.files).every(path) ||
				!strings(Object.values(pending.files)) ||
				pending.confirmations?.some((pair) => !strings(pair) || pair.length !== 2)))
	)
		throw new Error("Invalid memory state");
	return state;
}

function validModel(m: MemoryTask["approvedModel"]) {
	return (
		m === undefined ||
		!!(
			typeof m?.provider === "string" &&
			m.provider.trim() &&
			typeof m.modelId === "string" &&
			m.modelId.trim()
		)
	);
}
