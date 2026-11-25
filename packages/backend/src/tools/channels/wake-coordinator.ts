import type {
	ChannelCommittedPost,
	ChannelNotificationMember,
	ChannelNotificationSnapshotEntry,
} from "./types";

export interface PendingChannelUpdate {
	topic: string;
	epoch: number;
	upper: string;
}
interface PendingSession {
	root: string;
	updates: Map<string, PendingChannelUpdate>;
	running: boolean;
	version: number;
	timer?: ReturnType<typeof setTimeout>;
}

/** Only unacknowledged updates live here. The database remains membership/read authority. */
export class ChannelWakeCoordinator {
	private readonly sessions = new Map<string, PendingSession>();
	private disposed = false;
	constructor(
		private readonly attempt: (
			id: string,
			root: string,
			valid: () => boolean,
		) => Promise<"done" | "busy" | "paused">,
		private readonly onError: (id: string, error: unknown) => void,
	) {}

	post(post: ChannelCommittedPost): void {
		if (this.disposed) return;
		for (const recipient of post.recipients) {
			let state = this.sessions.get(recipient.sessionId);
			if (!state) {
				state = { root: post.projectRoot, updates: new Map(), running: false, version: 0 };
				this.sessions.set(recipient.sessionId, state);
			}
			if (state.root !== post.projectRoot) continue;
			const prior = state.updates.get(post.message.topic);
			if (!prior || prior.epoch !== recipient.epoch || BigInt(prior.upper) < BigInt(post.message.id))
				state.updates.set(post.message.topic, {
					topic: post.message.topic,
					epoch: recipient.epoch,
					upper: post.message.id,
				});
			this.schedule(recipient.sessionId, state, 0);
		}
	}

	pending(id: string): PendingChannelUpdate[] {
		return [...(this.sessions.get(id)?.updates.values() ?? [])];
	}

	/** A stale asynchronous eligibility read must not erase a newer membership/update. */
	prune(id: string, candidates: PendingChannelUpdate[], snapshot: ChannelNotificationMember[]): void {
		const state = this.sessions.get(id);
		if (!state) return;
		for (const candidate of candidates) {
			if (state.updates.get(candidate.topic) !== candidate) continue;
			const entry = snapshot.find((item) => item.topic === candidate.topic);
			if (!entry || entry.epoch !== candidate.epoch) state.updates.delete(candidate.topic);
		}
	}

	context(id: string, root: string, snapshot: ChannelNotificationSnapshotEntry[]): void {
		const state = this.sessions.get(id);
		if (!state || state.root !== root) return;
		for (const entry of snapshot) {
			const pending = state.updates.get(entry.topic);
			if (pending?.epoch === entry.epoch && BigInt(pending.upper) <= BigInt(entry.upper))
				state.updates.delete(entry.topic);
		}
		this.releaseEmpty(id, state);
	}

	clear(id: string): void {
		const state = this.sessions.get(id);
		if (!state) return;
		state.version++;
		state.updates.clear();
		if (state.timer) clearTimeout(state.timer);
		state.timer = undefined;
		this.releaseEmpty(id, state);
	}

	clearAll(): void {
		for (const id of this.sessions.keys()) this.clear(id);
	}

	check(id: string): void {
		const state = this.sessions.get(id);
		if (state) this.schedule(id, state, 0);
	}

	dispose(): void {
		this.disposed = true;
		for (const state of this.sessions.values()) if (state.timer) clearTimeout(state.timer);
		this.sessions.clear();
	}

	private releaseEmpty(id: string, state: PendingSession): void {
		if (!state.running && !state.updates.size && this.sessions.get(id) === state) {
			if (state.timer) clearTimeout(state.timer);
			this.sessions.delete(id);
		}
	}
	private schedule(id: string, state: PendingSession, delay: number): void {
		if (this.disposed || state.running || state.timer || !state.updates.size) return;
		// Only a target with pending work is retried. No global session scan or task replay.
		state.timer = setTimeout(() => {
			state.timer = undefined;
			void this.run(id, state);
		}, delay);
		state.timer.unref();
	}
	private async run(id: string, state: PendingSession): Promise<void> {
		if (this.disposed || this.sessions.get(id) !== state || state.running) return;
		state.running = true;
		const version = state.version;
		const valid = () => !this.disposed && this.sessions.get(id) === state && state.version === version;
		let result: "done" | "busy" | "paused" = "paused";
		try {
			result = await this.attempt(id, state.root, valid);
		} catch (error) {
			this.onError(id, error);
		} finally {
			state.running = false;
			if (result === "paused" && state.version === version) state.updates.clear();
			this.releaseEmpty(id, state);
			if (!this.disposed && this.sessions.get(id) === state)
				this.schedule(id, state, result === "busy" ? 100 : 0);
		}
	}
}
