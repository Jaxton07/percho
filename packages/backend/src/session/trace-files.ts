import { randomUUID } from "node:crypto";
import type { Stats } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { setImmediate as yieldToLoop } from "node:timers/promises";
import { encodeTrace } from "./trace-encoding";
import type { TraceIO } from "./trace-io";
import type { TraceLimits } from "./trace-policy";

interface Segment {
	file: string;
	id: string;
	bytes: number;
	startedAt: number;
	active: boolean;
	metadata: boolean;
	ino?: number;
	dev?: number;
}

function missing(error: unknown): boolean {
	return (error as NodeJS.ErrnoException).code === "ENOENT";
}

function traceName(name: string) {
	const match = /^trace-([^.]+)(?:\.([^.]+))?\.jsonl$/.exec(name);
	const id = match?.[1];
	return id ? { id, active: !match?.[2] } : undefined;
}

/** Disk state is owned by the same serial pump that appends diagnostics. */
export class TraceFiles {
	private segments = new Map<string, Segment>();
	private readonly directories = new Set<string>();
	private known = false;
	private dirty = true;
	private diskBytes = 0;
	private reservedBytes = 0;
	private controlBytes = 0;
	private nextScan = 0;
	private nextExpiry = 0;
	private reclaimAfter = 0;
	private lastMaintenance = 0;
	private lastError: string | undefined;

	constructor(
		private readonly root: string | undefined,
		private readonly io: TraceIO,
		private readonly limits: TraceLimits,
		private readonly now: () => number,
	) {}

	register(directory: string) {
		const target = resolve(directory, "traces");
		if (!this.directories.has(target)) {
			this.directories.add(target);
			this.dirty = true;
			this.known = false;
		}
	}

	snapshot() {
		return {
			inventory: !this.known
				? "unknown"
				: this.diskBytes > this.limits.maxDiskBytes
					? "converging"
					: this.lastError
						? "blocked"
						: "ready",
			diskBytes: this.diskBytes,
			reservedDiskBytes: this.reservedBytes,
			controlBytes: this.controlBytes,
			fileCount: this.segments.size,
			lastError: this.lastError,
		};
	}

	async maintain(): Promise<void> {
		const now = this.now();
		if (now < this.lastMaintenance) {
			this.nextScan = this.nextExpiry = this.reclaimAfter = 0;
		}
		this.lastMaintenance = now;
		if (this.dirty || this.now() >= this.nextScan) await this.scan();
		if (this.known) {
			if (this.now() >= this.nextExpiry) {
				await this.expire();
				this.nextExpiry = this.now() + this.limits.maintenanceIntervalMs;
			}
			await this.room(0);
		}
	}

	async append(file: string, id: string, data: Buffer, acceptedAt: number): Promise<boolean> {
		if (!this.known) return false;
		const existing = this.segments.get(file);
		if (
			existing &&
			(!existing.metadata ||
				existing.bytes + data.length > this.limits.segmentBytes ||
				this.now() - existing.startedAt >= this.limits.segmentDurationMs)
		)
			await this.seal(existing);
		const header = encodeTrace(
			{ type: "trace_custom", kind: "trace_segment", data: { startedAt: acceptedAt } },
			acceptedAt,
			512,
		);
		if (!(await this.room(data.length + header.length))) return false;
		let segment = this.segments.get(file);
		if (!segment) {
			segment = { file, id, bytes: 0, startedAt: acceptedAt, active: true, metadata: true };
			this.segments.set(file, segment);
			this.controlBytes = header.length;
			data = Buffer.concat([header, data]);
		}
		this.reservedBytes += data.length;
		try {
			await this.checkDirectory(dirname(file), true);
			await this.io.mkdir(dirname(file));
			await this.io.append(file, data);
			segment.bytes += data.length;
			this.diskBytes += data.length;
			return true;
		} catch (error) {
			try {
				const actual = await this.io.stat(file);
				this.diskBytes += actual.size - segment.bytes;
				segment.bytes = actual.size;
			} catch (statError) {
				if (missing(statError)) {
					this.diskBytes -= segment.bytes;
					this.segments.delete(file);
				} else {
					this.known = false;
					this.nextScan = this.now() + 5000;
				}
			}
			throw error;
		} finally {
			this.reservedBytes -= data.length;
			this.controlBytes = 0;
		}
	}

	async remove(
		id: string,
		directory: string,
		canRemove: () => Promise<boolean>,
	): Promise<"removed" | "superseded" | "retry"> {
		const target = resolve(directory, "traces");
		try {
			if (!(await canRemove())) return "superseded";
			await this.checkDirectory(target);
			for await (const entry of this.io.entries(target)) {
				if (!entry.isFile() || traceName(entry.name)?.id !== id) continue;
				if (!(await canRemove())) return "superseded";
				const file = join(target, entry.name);
				try {
					await this.io.unlink(file);
				} catch (error) {
					if (!missing(error)) throw error;
				}
				const segment = this.segments.get(file);
				if (segment) {
					this.diskBytes -= segment.bytes;
					this.segments.delete(file);
				}
				await yieldToLoop();
			}
			this.lastError = undefined;
			return "removed";
		} catch (error) {
			if (missing(error)) return "removed";
			this.lastError = String(error).slice(0, 256);
			return "retry";
		}
	}

	private async scan(): Promise<void> {
		const discovered = new Map<string, Segment>();
		try {
			if (this.root) {
				for (const section of ["sessions", "sessions-subagents"]) {
					const parent = join(this.root, section);
					this.directories.add(join(parent, "traces"));
					try {
						const info = await this.io.stat(parent);
						if (info.isSymbolicLink()) throw new Error("Trace root is a symbolic link");
						for await (const entry of this.io.entries(parent)) {
							if (entry.isDirectory() && entry.name !== "traces")
								this.directories.add(join(parent, entry.name, "traces"));
						}
					} catch (error) {
						if (!missing(error)) throw error;
					}
				}
			}
			for (const directory of this.directories) {
				try {
					await this.checkDirectory(directory);
					let count = 0;
					for await (const entry of this.io.entries(directory)) {
						const name = traceName(entry.name);
						if (!entry.isFile() || !name) continue;
						const file = join(directory, entry.name);
						let state: Stats;
						try {
							state = await this.io.stat(file);
						} catch (error) {
							if (missing(error)) continue;
							throw error;
						}
						if (!state.isFile() || state.isSymbolicLink()) continue;
						const previous = this.segments.get(file);
						let time: Pick<Segment, "startedAt" | "metadata">;
						try {
							time =
								previous?.ino === state.ino && previous?.dev === state.dev
									? { startedAt: previous.startedAt, metadata: previous.metadata }
									: await this.segmentTime(file, state.mtimeMs);
						} catch (error) {
							if (missing(error)) continue;
							throw error;
						}
						discovered.set(file, {
							file,
							id: name.id,
							bytes: state.size,
							...time,
							ino: state.ino,
							dev: state.dev,
							active: name.active,
						});
						if (++count % 32 === 0) await yieldToLoop();
					}
				} catch (error) {
					if (!missing(error)) throw error;
				}
			}
			this.segments = discovered;
			this.diskBytes = [...discovered.values()].reduce((total, segment) => total + segment.bytes, 0);
			this.known = true;
			this.dirty = false;
			this.lastError = undefined;
			this.nextScan = this.now() + this.limits.maintenanceIntervalMs;
		} catch (error) {
			this.known = false;
			this.dirty = false;
			this.lastError = String(error).slice(0, 256);
			this.nextScan = this.now() + 5000;
		}
	}

	private async checkDirectory(directory: string, allowMissing = false) {
		const root = this.root ? resolve(this.root) : undefined;
		const boundary = root && directory.startsWith(`${root}${sep}`) ? root : dirname(dirname(directory));
		for (let target = directory; target !== boundary; target = dirname(target)) {
			try {
				const info = await this.io.stat(target);
				if (info.isSymbolicLink()) throw new Error("Trace directory is a symbolic link");
			} catch (error) {
				if (!allowMissing || !missing(error)) throw error;
			}
		}
	}

	private async segmentTime(file: string, fallback: number) {
		const line = await this.io.head(file);
		try {
			const event = JSON.parse(line);
			const marker = event.type === "trace_custom" && event.kind === "trace_segment";
			const time = marker ? event.data?.startedAt : event.ts;
			const valid = typeof time === "number" && Number.isFinite(time) && time >= 0;
			return { startedAt: valid ? time : fallback, metadata: marker && valid };
		} catch {
			return { startedAt: fallback, metadata: false };
		}
	}

	private async expire() {
		for (const segment of this.segments.values()) {
			try {
				const age = this.now() - segment.startedAt;
				if (segment.active && age >= this.limits.segmentDurationMs) await this.seal(segment);
				if (age >= this.limits.retentionMs && this.segments.has(segment.file)) {
					await this.checkDirectory(dirname(segment.file));
					await this.io.unlink(segment.file);
					this.segments.delete(segment.file);
					this.diskBytes -= segment.bytes;
				}
			} catch (error) {
				this.lastError = String(error).slice(0, 256);
			}
		}
	}

	private async seal(segment: Segment): Promise<void> {
		const target = join(dirname(segment.file), `trace-${segment.id}.${randomUUID()}.jsonl`);
		try {
			await this.checkDirectory(dirname(segment.file));
			await this.io.rename(segment.file, target);
			this.segments.delete(segment.file);
			segment.file = target;
			segment.active = false;
			this.segments.set(target, segment);
		} catch (error) {
			if (!missing(error)) throw error;
			this.segments.delete(segment.file);
			this.diskBytes -= segment.bytes;
		}
	}

	private async room(bytes: number): Promise<boolean> {
		if (this.diskBytes + this.reservedBytes + bytes <= this.limits.maxDiskBytes) return true;
		if (this.now() < this.reclaimAfter) return false;
		const failed = new Set<Segment>();
		while (this.diskBytes + this.reservedBytes + bytes > this.limits.maxDiskBytes) {
			let oldest: Segment | undefined;
			for (const segment of this.segments.values())
				if (!failed.has(segment) && (!oldest || segment.startedAt < oldest.startedAt)) oldest = segment;
			if (!oldest) {
				this.reclaimAfter = this.now() + 5000;
				return false;
			}
			try {
				if (oldest.active) await this.seal(oldest);
				if (!this.segments.has(oldest.file)) continue;
				await this.checkDirectory(dirname(oldest.file));
				await this.io.unlink(oldest.file);
				this.segments.delete(oldest.file);
				this.diskBytes -= oldest.bytes;
			} catch (error) {
				if (missing(error)) {
					this.segments.delete(oldest.file);
					this.diskBytes -= oldest.bytes;
				} else {
					this.lastError = String(error).slice(0, 256);
					failed.add(oldest);
				}
			}
			await yieldToLoop();
		}
		this.lastError = undefined;
		return true;
	}
}
