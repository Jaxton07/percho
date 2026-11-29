import type { AgentSession } from "@earendil-works/pi-coding-agent";

export type DeliveryResult = "done" | "busy" | "paused";
export interface DeliveryContext {
	valid(): boolean;
	/** work must admit the SDK task synchronously, with all async preparation finished beforehand. */
	start(session: AgentSession, work: () => Promise<void>): Promise<void> | undefined;
}
export interface DeliverySource {
	/** Unacknowledged intent, including a source that preparation must reject with a diagnostic. */
	pending(): boolean;
	attempt(context: DeliveryContext): Promise<DeliveryResult>;
	onError(error: unknown): void;
}
interface PendingSession {
	sources: Map<DeliverySource, object>;
	running?: DeliverySource;
	timer?: ReturnType<typeof setTimeout>;
}

/** Serializes automatic admission per session. Sources own business facts and acknowledgement. */
export class AutomaticDelivery {
	private readonly sessions = new Map<string, PendingSession>();
	private disposed = false;

	notify(id: string, source: DeliverySource): void {
		if (this.disposed || !source.pending()) return;
		let state = this.sessions.get(id);
		if (!state) {
			state = { sources: new Map() };
			this.sessions.set(id, state);
		}
		if (!state.sources.has(source)) state.sources.set(source, {});
		this.schedule(id, state, 0);
	}
	check(id: string): void {
		const state = this.sessions.get(id);
		if (state) this.schedule(id, state, 0);
	}
	status(id: string, source: DeliverySource): "running" | "pending" | undefined {
		const state = this.sessions.get(id);
		if (state?.running === source) return "running";
		if (state?.sources.has(source)) return "pending";
	}
	cancel(id: string, source?: DeliverySource): void {
		const state = this.sessions.get(id);
		if (!state) return;
		if (source) state.sources.delete(source);
		else state.sources.clear();
		if (state.timer) clearTimeout(state.timer);
		state.timer = undefined;
		this.releaseEmpty(id, state);
		this.schedule(id, state, 0);
	}
	dispose(): void {
		this.disposed = true;
		for (const state of this.sessions.values()) if (state.timer) clearTimeout(state.timer);
		this.sessions.clear();
	}
	private releaseEmpty(id: string, state: PendingSession): void {
		if (!state.running && !state.sources.size && this.sessions.get(id) === state) {
			if (state.timer) clearTimeout(state.timer);
			this.sessions.delete(id);
		}
	}
	private schedule(id: string, state: PendingSession, delay: number): void {
		if (this.disposed || state.running || state.timer || !state.sources.size) return;
		state.timer = setTimeout(() => {
			state.timer = undefined;
			void this.run(id, state);
		}, delay);
		state.timer.unref();
	}
	private async run(id: string, state: PendingSession): Promise<void> {
		if (this.disposed || this.sessions.get(id) !== state || state.running) return;
		for (const source of state.sources.keys()) if (!source.pending()) state.sources.delete(source);
		const first = state.sources.entries().next().value;
		if (!first) {
			this.releaseEmpty(id, state);
			return;
		}
		const [source, token] = first;
		state.running = source;
		const valid = () =>
			!this.disposed && this.sessions.get(id) === state && state.sources.get(source) === token;
		let result: DeliveryResult = "paused";
		try {
			result = await source.attempt({
				valid,
				start: (session, work) => {
					if (!valid()) return;
					const lease = session.tryAcquireIdleLease({ cancelCacheWarming: true });
					if (!lease) return;
					lease.release();
					return work();
				},
			});
		} catch (error) {
			if (valid()) source.onError(error);
		} finally {
			state.running = undefined;
			if (state.sources.get(source) === token) {
				state.sources.delete(source);
				// Rotate sources so a busy or frequently updated source cannot starve another.
				if (result !== "paused" && source.pending()) state.sources.set(source, token);
			}
			this.releaseEmpty(id, state);
			if (this.sessions.get(id) === state) this.schedule(id, state, result === "busy" ? 100 : 0);
		}
	}
}
