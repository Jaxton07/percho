import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { MemoryCommand, MemoryPreview, MemoryRange, MemorySnapshot } from "@percho/shared";
import { isThinkingLevel, type MemoryKind, type MemorySource, type MemoryTask } from "@percho/shared";
import { JsonStore } from "../json-store";
import type { MemoryHost, MemoryState } from "./contracts";
import { candidates, evidenceTools, redact } from "./evidence";
import { keeperModel, ModelUnavailable, runKeeper } from "./keeper";
import { memoryLog } from "./log";
import { initialize } from "./repository";
import { digest, ensureGit, snapshot, watchDocuments } from "./versions";

export class MemoryService {
	private readonly store: JsonStore<MemoryState>;
	private git = false;
	private state!: MemoryState;
	async log(id: string) {
		if (!this.state.tasks.some((t) => t.attempts.some((a) => a.sessionId === id)))
			throw new Error("Unknown attempt");
		return memoryLog(this.host.agentDir, id);
	}
	async delivered(id: string) {
		await this.update((d) => {
			const task = d.tasks.find((t) => t.id === id);
			if (task) task.delivered = true;
		});
	}
	constructor(readonly host: MemoryHost) {
		this.store = new JsonStore<MemoryState>({
			path: join(host.agentDir, "memory-state", "tasks.json"),
			mode: 0o600,
			durable: true,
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
		this.state = await this.store.update(fn);
		this.host.changed();
	}
	private pendingPreview?: MemoryPreview;
	async preview(range: MemoryRange) {
		if (!this.enabled || ![7, 30, "all"].includes(range)) throw new Error("Invalid history range");
		const to = Date.now();
		const model = await keeperModel(this.host, this.state.settings);
		const pages = await candidates(this.host, this.state, range === "all" ? 0 : to - range * 86400000, to);
		const from =
			range === "all"
				? pages.reduce((min, p) => p.messages.reduce((n, m) => Math.min(n, m.at), min), to)
				: to - range * 86400000;
		this.pendingPreview = { range, from, to, count: pages.length, model: `${model.provider}/${model.id}` };
		return { ...this.pendingPreview };
	}
	private stopping = false;
	private live = new Map<string, { controller: AbortController; write: boolean; result: Promise<void> }>();
	async stop() {
		this.stopping = true;
		for (const run of this.live.values()) run.controller.abort();
		await Promise.allSettled([...this.live.values()].map((run) => run.result));
	}
	async submit(
		kind: MemoryKind,
		content?: string,
		source?: MemorySource,
		runId?: string,
		from?: number,
		to = Date.now(),
	) {
		let job: MemoryTask = {
			id: randomUUID(),
			createdAt: Date.now(),
			status: "queued",
			kind,
			content: content && redact(content),
			source,
			runId,
			from,
			to,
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
			else d.tasks.push(job);
		});
		this.pump();
		return job;
	}
	private pump() {
		if (!this.enabled || this.stopping) return;
		for (const task of this.state.tasks) {
			if (task.status !== "queued" || this.live.has(task.id)) continue;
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
			if ((await digest(join(cwd, file))) !== pending.files[file])
				throw new Error(`Pending memory version changed. Review ${file}`);
		}
		const commit = await snapshot(cwd, `Memory ${owner.kind} ${owner.id}`, files);
		await this.update((d) => {
			const job = d.tasks.find((t) => t.id === pending.id);
			if (job) {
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
				if (t) fn(t);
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
				? await candidates(this.host, this.state, task.from, task.to ?? task.createdAt)
				: [];
			const count = pages.reduce((n, p) => n + p.messages.length, 0);
			if (batch)
				await patch((t) => {
					t.total = t.completed + count;
				});
			const tools = evidenceTools(this.host, task, pages, async (keys, outcome) => {
				signal.throwIfAborted();
				await this.update((d) => {
					const t = d.tasks.find((x) => x.id === task.id);
					if (t?.status !== "running") throw new Error("Task paused");
					const known = new Set(d.processed);
					for (const key of keys)
						if (!known.has(key)) {
							d.processed.push(key);
							t.completed++;
						}
					t.outcomes ??= [];
					t.outcomes.push(redact(outcome).slice(0, 500));
				});
			});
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
			const summary =
				batch && !count
					? ""
					: await runKeeper(
							this.host,
							this.state.settings,
							task,
							signal,
							tools,
							(attempt) =>
								patch((t) => {
									const previous = t.attempts.find((a) => a.sessionId === attempt.sessionId);
									if (previous) Object.assign(previous, attempt);
									else t.attempts.push(attempt);
								}),
							watch ? [watch.extension] : [],
						);
			const changed = (await watch?.changes()) ?? [];
			await patch((t) => {
				t.changed = [...new Set([...t.changed, ...changed])];
				t.summary = summary;
			});
			const progress = this.state.tasks.find((t) => t.id === task.id);
			if (progress && progress.completed < progress.total)
				throw new Error("Unconfirmed messages remain. Resume to process them.");
			if (this.git && changed.length) {
				const files = Object.fromEntries(
					await Promise.all(changed.map(async (path) => [path, await digest(join(cwd, path))] as const)),
				);
				await this.update((d) => {
					d.pendingVersion = { id: task.id, files };
				});
				await this.finishVersion();
			} else {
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
					: error instanceof ModelUnavailable
						? "paused"
						: "failed";
				t.error = redact(String(error));
				t.endedAt = Date.now();
			});
		}
		const finished = this.state.tasks.find((t) => t.id === task.id);
		if (finished) this.host.finished(finished);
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
				if (!d.settings.enabled) d.periods.push({ from: Date.now() });
				d.settings.enabled = true;
			});
		} else if (command.action === "disable") {
			this.pendingPreview = undefined;
			await this.update((d) => {
				const current = d.periods.at(-1);
				if (current && d.settings.enabled) current.to = Date.now();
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
			if (
				(model !== undefined &&
					(!model || typeof model.provider !== "string" || typeof model.modelId !== "string")) ||
				(model && (!model.provider?.trim() || !model.modelId?.trim())) ||
				(thinkingLevel !== undefined && !isThinkingLevel(thinkingLevel))
			)
				throw new Error("Invalid memory model");
			await this.update((d) => {
				d.settings = { enabled: d.settings.enabled, model, thinkingLevel };
			});
		} else if (command.action === "backfill") {
			const preview = this.pendingPreview;
			if (!preview || !isDeepStrictEqual(command.preview, preview))
				throw new Error("Preview again before importing");
			const model = await keeperModel(this.host, this.state.settings);
			if (preview.model !== `${model.provider}/${model.id}`) throw new Error("Model changed. Preview again.");
			this.pendingPreview = undefined;
			await this.submit("backfill", undefined, undefined, undefined, preview.from, preview.to);
		} else if (command.action === "consolidate") {
			await this.submit("consolidate");
		} else if (command.action === "pause" || command.action === "resume" || command.action === "retry") {
			const pause = command.action === "pause";
			await this.update((d) => {
				const t = d.tasks.find((t) => t.id === command.taskId);
				if (
					!d.settings.enabled ||
					!t ||
					t.kind === "query" ||
					!(pause ? ["queued", "running"] : ["failed", "paused", "interrupted"]).includes(t.status)
				)
					throw new Error("Action unavailable");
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
