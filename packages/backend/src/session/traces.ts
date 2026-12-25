import { dirname, join, resolve } from "node:path";
import { setImmediate as yieldToLoop } from "node:timers/promises";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { slimBulkyEvent, slimMessageUpdate } from "./event-slim";
import { encodeTrace } from "./trace-encoding";
import { TraceFiles } from "./trace-files";
import { type TraceIO, traceIO } from "./trace-io";
import { TRACE_LIMITS, type TraceLimits } from "./trace-policy";

const CONTROL_BYTES = 1024;
export interface TraceOptions {
	agentDir?: string;
	limits?: Partial<TraceLimits>;
	io?: Partial<TraceIO>;
	now?: () => number;
}

type LossReason =
	| "buffer_overflow"
	| "write_failed"
	| "close_timeout"
	| "capacity"
	| "deleted"
	| "cleanup_pending";
interface Writer {
	id: string;
	file: string;
	closed: boolean;
	pending: number;
	inFlight: boolean;
	newline: boolean;
	timedOut: boolean;
	done: Promise<void>;
	finish: () => void;
}
interface Pending {
	writer: Writer;
	data: Buffer;
	acceptedAt: number;
}

interface Deletion {
	id: string;
	directory: string;
	nextAttempt: number;
	canRemove: () => Promise<boolean>;
	done: Promise<boolean>;
	finish: (removed: boolean) => void;
}

/** One bounded queue and one writer for every session owned by this backend. */
export class SessionTraces {
	readonly io: TraceIO;
	private readonly files: TraceFiles;
	private readonly limits;
	private readonly now;
	private readonly current = new Map<string, Writer>();
	private readonly owners = new WeakMap<object, Writer>();
	private readonly writers = new Set<Writer>();
	private readonly deletions = new Map<string, Deletion>();
	private queue: Array<Pending | undefined> = [];
	private head = 0;
	private queuedBytes = 0;
	private inFlightBytes = 0;
	private droppedEvents = 0;
	private losses: Partial<Record<LossReason, number>> = {};
	private lastError: string | undefined;
	private closeTimeouts = 0;
	private timer: ReturnType<typeof setInterval> | undefined;
	private scheduled: ReturnType<typeof setImmediate> | undefined;
	private flushing: Promise<void> | undefined;
	private disposal: Promise<void> | undefined;
	private disposed = false;
	private started = false;

	constructor(private readonly options: TraceOptions = {}) {
		this.io = { ...traceIO, ...options.io };
		this.limits = { ...TRACE_LIMITS, ...options.limits };
		this.now = options.now ?? Date.now;
		this.files = new TraceFiles(options.agentDir, this.io, this.limits, this.now);
	}

	initialize(): void {
		if (this.disposed) return;
		this.started = true;
		this.ensureTimer();
		this.schedule();
	}

	async start(id: string, directory: string | undefined, owner?: object): Promise<void> {
		if (!directory || this.disposed) return;
		const file = resolve(directory, "traces", `trace-${id}.jsonl`);
		// Keep any preceding deletion in the serial pump: dropping it here would let
		// the old in-flight append survive in the new owner's log.
		const previous = this.current.get(id);
		if (previous) this.close(previous);
		let finish!: () => void;
		const done = new Promise<void>((resolve) => {
			finish = resolve;
		});
		const writer: Writer = {
			id,
			file,
			closed: false,
			pending: 0,
			inFlight: false,
			newline: false,
			timedOut: false,
			done,
			finish,
		};
		this.current.set(id, writer);
		if (owner) this.owners.set(owner, writer);
		this.writers.add(writer);
		this.files.register(directory);
		this.initialize();
	}

	record(id: string, event: AgentSessionEvent, owner?: object): void {
		const writer = owner ? this.owners.get(owner) : this.current.get(id);
		if (writer && writer.id === id && !writer.closed && !this.disposed)
			this.enqueue(writer, encodeTrace(traceEvent(event), this.now(), this.limits.maxEventBytes));
	}

	recordCustom(id: string, kind: string, data: unknown, owner?: object): void {
		const writer = owner ? this.owners.get(owner) : this.current.get(id);
		if (writer && writer.id === id && !writer.closed && !this.disposed)
			this.enqueue(
				writer,
				encodeTrace({ type: "trace_custom", kind, data }, this.now(), this.limits.maxEventBytes),
			);
	}

	snapshot() {
		const disk = this.files.snapshot();
		return {
			...disk,
			queuedBytes: this.queuedBytes,
			inFlightBytes: this.inFlightBytes + disk.controlBytes,
			droppedEvents: this.droppedEvents,
			lastError: this.lastError ?? disk.lastError,
			closeTimeouts: this.closeTimeouts,
			activeWriters: this.current.size,
			pendingWriters: this.writers.size,
			pendingDeletions: this.deletions.size,
		};
	}

	async stop(id: string, owner?: object): Promise<void> {
		const writer = owner ? this.owners.get(owner) : this.current.get(id);
		if (!writer || writer.id !== id) return;
		this.close(writer);
		if (writer.timedOut) return;
		void this.flush();
		if (!(await this.within(writer.done))) {
			this.closeTimeouts++;
			writer.timedOut = true;
			this.discard(writer, "close_timeout");
		}
	}

	/** False means not confirmed removed; the caller still owns durable cleanup responsibility. */
	async remove(id: string, sessionFile: string, canRemove = async () => true): Promise<boolean> {
		if (this.disposed) return false;
		const directory = dirname(resolve(sessionFile));
		const file = join(directory, "traces", `trace-${id}.jsonl`);
		let alreadyTimedOut = false;
		let request = this.deletions.get(file);
		if (!request) {
			for (const writer of this.writers) {
				if (writer.id !== id || writer.file !== file) continue;
				alreadyTimedOut ||= writer.timedOut;
				this.close(writer);
				this.discard(writer, "deleted");
			}
			let finish!: (removed: boolean) => void;
			const done = new Promise<boolean>((resolve) => {
				finish = resolve;
			});
			request = { id, directory, canRemove, nextAttempt: 0, done, finish };
			this.deletions.set(file, request);
		}
		this.files.register(directory);
		this.initialize();
		void this.flush();
		if (alreadyTimedOut) return false;
		if (await this.within(request.done)) return request.done;
		for (const writer of this.writers) if (writer.id === id && writer.file === file) writer.timedOut = true;
		return false;
	}

	disposeAll(): Promise<void> {
		if (this.disposal) return this.disposal;
		this.disposed = true;
		if (this.scheduled) clearImmediate(this.scheduled);
		this.scheduled = undefined;
		if (this.timer) clearInterval(this.timer);
		this.timer = undefined;
		for (const writer of this.writers) this.close(writer);
		if (this.started) void this.flush();
		this.disposal = (async () => {
			const timedOut = [...this.writers].some((writer) => writer.timedOut);
			if (
				timedOut ||
				!(await this.within(Promise.all([this.flushing, ...[...this.writers].map((writer) => writer.done)])))
			) {
				this.closeTimeouts++;
				for (const writer of this.writers) this.discard(writer, "close_timeout");
			}
		})();
		return this.disposal;
	}

	private enqueue(writer: Writer, data: Buffer): void {
		const available = this.limits.maxBufferBytes - CONTROL_BYTES;
		while (this.queuedBytes + this.inFlightBytes + data.length > available) {
			const dropped = this.take();
			if (!dropped) {
				this.lose("buffer_overflow");
				return;
			}
			this.lose("buffer_overflow");
			this.finished(dropped.writer);
		}
		this.queue.push({ writer, data, acceptedAt: this.now() });
		this.queuedBytes += data.length;
		writer.pending++;
		if (this.queuedBytes >= this.limits.batchBytes || this.queue.length - this.head >= 128) this.schedule();
	}

	private take(): Pending | undefined {
		while (this.head < this.queue.length) {
			const entry = this.queue[this.head];
			this.queue[this.head++] = undefined;
			if (!entry) continue;
			this.queuedBytes -= entry.data.length;
			entry.writer.pending--;
			this.compact();
			return entry;
		}
		this.queue = [];
		this.head = 0;
		return undefined;
	}

	private peek(): Pending | undefined {
		while (this.head < this.queue.length && !this.queue[this.head]) this.head++;
		this.compact();
		return this.queue[this.head];
	}

	private compact() {
		if (this.head === this.queue.length) {
			this.queue = [];
			this.head = 0;
		} else if (this.head >= 4096 && this.head > this.queue.length / 2) {
			this.queue = this.queue.slice(this.head);
			this.head = 0;
		}
	}

	private lose(reason: LossReason, count = 1) {
		this.droppedEvents += count;
		this.losses[reason] = (this.losses[reason] ?? 0) + count;
	}

	private schedule() {
		if (this.scheduled || this.flushing) return;
		this.scheduled = setImmediate(() => {
			this.scheduled = undefined;
			void this.flush();
		});
		this.scheduled.unref();
	}

	private ensureTimer() {
		if (this.timer) return;
		this.timer = setInterval(() => {
			void this.flush();
		}, this.limits.flushIntervalMs);
		this.timer.unref();
	}

	private flush(): Promise<void> {
		if (this.flushing) return this.flushing;
		this.flushing = this.writeQueue().finally(() => {
			this.flushing = undefined;
			if (this.peek()) this.schedule();
			if (
				!this.options.agentDir &&
				this.current.size === 0 &&
				this.writers.size === 0 &&
				this.deletions.size === 0 &&
				this.timer
			) {
				clearInterval(this.timer);
				this.timer = undefined;
			}
		});
		return this.flushing;
	}

	private async writeQueue(): Promise<void> {
		await this.files.maintain();
		await this.removeFiles();
		while (this.peek()) {
			await this.files.maintain();
			await this.removeFiles();
			const first = this.take();
			if (!first) break;
			const writer = first.writer;
			const buffers = [first.data];
			let bytes = first.data.length,
				count = 1;
			let next = this.peek();
			while (next?.writer === writer && bytes + next.data.length <= this.limits.batchBytes - CONTROL_BYTES) {
				this.take();
				buffers.push(next.data);
				bytes += next.data.length;
				count++;
				next = this.peek();
			}
			const losses = this.losses;
			this.losses = {};
			if (Object.keys(losses).length) {
				const dropped = Object.values(losses).reduce((n, value) => n + value, 0);
				buffers.unshift(
					encodeTrace(
						{ type: "trace_gap", scope: "execution", reason: "diagnostic_loss", dropped, reasons: losses },
						this.now(),
						CONTROL_BYTES / 2,
					),
				);
			}
			if (writer.newline) {
				buffers.unshift(Buffer.from("\n"));
				writer.newline = false;
			}
			const data = Buffer.concat(buffers);
			writer.inFlight = true;
			this.inFlightBytes = data.length;
			try {
				const cleaning = this.deletions.has(writer.file);
				if (cleaning || !(await this.files.append(writer.file, writer.id, data, first.acceptedAt))) {
					this.lose(cleaning ? "cleanup_pending" : "capacity", count);
					for (const [reason, amount] of Object.entries(losses))
						this.losses[reason as LossReason] = (this.losses[reason as LossReason] ?? 0) + amount;
				}
				this.lastError = undefined;
			} catch (error) {
				writer.newline = true;
				for (const [reason, count] of Object.entries(losses))
					this.losses[reason as LossReason] = (this.losses[reason as LossReason] ?? 0) + count;
				this.lose("write_failed", count);
				this.lastError = String(error).slice(0, 256);
			} finally {
				this.inFlightBytes = 0;
				writer.inFlight = false;
				this.finished(writer);
			}
			await yieldToLoop();
		}
		await this.removeFiles();
	}

	private async removeFiles() {
		for (const [file, request] of this.deletions) {
			if (request.nextAttempt - this.now() > 5000) request.nextAttempt = 0;
			if (request.nextAttempt > this.now()) continue;
			const result = await this.files.remove(request.id, request.directory, request.canRemove);
			if (result === "retry") request.nextAttempt = this.now() + 5000;
			else {
				this.deletions.delete(file);
				request.finish(result === "removed");
			}
		}
	}

	private close(writer: Writer) {
		writer.closed = true;
		if (this.current.get(writer.id) === writer) this.current.delete(writer.id);
		this.finished(writer);
	}

	private finished(writer: Writer) {
		if (writer.closed && writer.pending === 0 && !writer.inFlight) {
			this.writers.delete(writer);
			writer.finish();
		}
	}

	private discard(writer: Writer, reason: LossReason) {
		for (let i = this.head; i < this.queue.length; i++) {
			const entry = this.queue[i];
			if (entry?.writer !== writer) continue;
			this.queue[i] = undefined;
			this.queuedBytes -= entry.data.length;
			writer.pending--;
			this.lose(reason);
		}
		this.queue = this.queue.filter((entry) => entry !== undefined);
		this.head = 0;
		this.finished(writer);
	}

	private async within(work: Promise<unknown>): Promise<boolean> {
		let timer!: ReturnType<typeof setTimeout>;
		const timeout = new Promise<boolean>((resolve) => {
			timer = setTimeout(() => resolve(false), this.limits.closeTimeoutMs);
		});
		try {
			return await Promise.race([work.then(() => true), timeout]);
		} finally {
			clearTimeout(timer);
		}
	}
}

/** Keep delivery order and source identity; entry bodies belong to session history, not diagnostic copies. */
function traceEvent(event: AgentSessionEvent): unknown {
	if (event.type === "agent_end") return { type: "agent_end", willRetry: event.willRetry };
	if (event.type === "message_update" && event.assistantMessageEvent.type === "toolcall_start") {
		const { contentIndex, partial } = event.assistantMessageEvent;
		return {
			type: "message_update",
			assistantMessageEvent: {
				type: "toolcall_start",
				contentIndex,
				partial: {
					content: partial.content.map((block) =>
						block.type === "toolCall" ? { type: block.type, name: block.name } : { type: block.type },
					),
				},
			},
		};
	}
	if (event.type === "entry_appended") {
		const { id, parentId, timestamp, type } = event.entry;
		return {
			type: "trace_custom",
			kind: "entry_appended",
			data: {
				id,
				parentId,
				timestamp,
				type,
				...("customType" in event.entry ? { customType: event.entry.customType } : {}),
			},
		};
	}
	return slimBulkyEvent(slimMessageUpdate(event));
}
