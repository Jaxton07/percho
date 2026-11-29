import type {
	AutomaticDelivery,
	DeliveryContext,
	DeliveryResult,
	DeliverySource,
} from "../../session/automatic-delivery";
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
	source: DeliverySource;
}

/** Only unacknowledged updates live here. The database remains membership/read authority. */
export class ChannelWakeCoordinator {
	private readonly sessions = new Map<string, PendingSession>();
	private disposed = false;
	constructor(
		private readonly delivery: AutomaticDelivery,
		private readonly attempt: (id: string, root: string, context: DeliveryContext) => Promise<DeliveryResult>,
		private readonly onError: (id: string, error: unknown) => void,
	) {}

	post(post: ChannelCommittedPost): void {
		if (this.disposed) return;
		for (const recipient of post.recipients) {
			let state = this.sessions.get(recipient.sessionId);
			if (!state) {
				state = this.createSession(recipient.sessionId, post.projectRoot);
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
			this.delivery.notify(recipient.sessionId, state.source);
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
		this.delivery.cancel(id, state.source);
		state.updates.clear();
		this.releaseEmpty(id, state);
	}

	clearAll(): void {
		for (const id of this.sessions.keys()) this.clear(id);
	}

	check(id: string): void {
		this.delivery.check(id);
	}

	dispose(): void {
		this.disposed = true;
		this.clearAll();
		this.sessions.clear();
	}

	private releaseEmpty(id: string, state: PendingSession, completed = false): void {
		if (
			!state.updates.size &&
			(completed || !this.delivery.active(id, state.source)) &&
			this.sessions.get(id) === state
		) {
			this.sessions.delete(id);
			this.delivery.cancel(id, state.source);
		}
	}
	private createSession(id: string, root: string): PendingSession {
		const state: PendingSession = {
			root,
			updates: new Map(),
			source: {
				pending: () => state.updates.size > 0,
				attempt: async (context) => {
					try {
						const result = await this.attempt(id, root, context);
						if (result === "paused" && context.valid()) state.updates.clear();
						return result;
					} finally {
						this.releaseEmpty(id, state, true);
					}
				},
				onError: (error) => {
					state.updates.clear();
					this.releaseEmpty(id, state, true);
					this.onError(id, error);
				},
			},
		};
		return state;
	}
}
