import {
	type EnvironmentRef,
	environmentEntityKey,
	type PendingInteractionNotificationTarget,
	sameEnvironment,
} from "@percho/shared";

/** Tracks only live request events; snapshots never create notifications. */
export class PendingInteractionNotifications {
	private pending = new Map<string, PendingInteractionNotificationTarget>();
	constructor(
		private readonly options: {
			enabled: () => boolean;
			background: () => boolean;
			ready: () => Promise<void>;
			send: (target: PendingInteractionNotificationTarget, valid: () => boolean) => void;
		},
	) {}
	private key(target: PendingInteractionNotificationTarget) {
		return JSON.stringify([
			environmentEntityKey(target.environment, target.sessionId),
			target.interaction.kind,
			target.interaction.id,
		]);
	}
	request(target: PendingInteractionNotificationTarget) {
		const key = this.key(target);
		if (this.pending.has(key)) return;
		this.pending.set(key, target);
		const valid = () => this.pending.get(key) === target;
		if (!this.options.background()) return;
		void this.options
			.ready()
			.then(() => {
				if (valid() && this.options.enabled() && this.options.background()) this.options.send(target, valid);
			})
			.catch(() => {});
	}
	resolve(target: PendingInteractionNotificationTarget) {
		this.pending.delete(this.key(target));
	}
	detach(environment: EnvironmentRef) {
		for (const [key, target] of this.pending) {
			if (sameEnvironment(environment, target.environment)) this.pending.delete(key);
		}
	}
	clear() {
		this.pending.clear();
	}
}
