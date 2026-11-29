import { type ChannelHistoryPage, type ChannelObservedMessage, environmentKey } from "@percho/shared";
import type { ChannelViewTarget } from "../../stores/channel-navigation";

export interface ChannelHistorySnapshot {
	messages: readonly ChannelObservedMessage[];
	frontier?: string;
	page?: ChannelHistoryPage;
	olderCursor?: string;
	newerCursor?: string;
}

const empty: ChannelHistorySnapshot = { messages: [] };
const cache = new Map<string, ChannelHistorySnapshot>();
const listeners = new Map<string, Set<() => void>>();
const key = (target: ChannelViewTarget) =>
	JSON.stringify([environmentKey(target.environment), target.databaseId, target.projectRoot, target.topic]);

export function getChannelHistorySnapshot(target: ChannelViewTarget): ChannelHistorySnapshot {
	return cache.get(key(target)) ?? empty;
}

export function subscribeChannelHistory(target: ChannelViewTarget, notify: () => void): () => void {
	const id = key(target);
	let group = listeners.get(id);
	if (!group) {
		group = new Set();
		listeners.set(id, group);
	}
	group.add(notify);
	return () => {
		group.delete(notify);
		if (!group.size) listeners.delete(id);
	};
}

function publish(target: ChannelViewTarget, snapshot: ChannelHistorySnapshot): void {
	const id = key(target);
	cache.set(id, snapshot);
	for (const notify of listeners.get(id) ?? []) notify();
}

function combine(
	existing: readonly ChannelObservedMessage[],
	incoming: readonly ChannelObservedMessage[],
): ChannelObservedMessage[] {
	const messages = new Map(existing.map((message) => [message.id, message]));
	for (const message of incoming) messages.set(message.id, message);
	return [...messages.values()].sort((a, b) =>
		BigInt(a.id) < BigInt(b.id) ? -1 : BigInt(a.id) > BigInt(b.id) ? 1 : 0,
	);
}

/** A send confirmation is not evidence that intervening history was queried. */
export function mergeConfirmedChannelMessage(
	target: ChannelViewTarget,
	message: ChannelObservedMessage,
): void {
	const current = getChannelHistorySnapshot(target);
	publish(target, { ...current, messages: combine(current.messages, [message]) });
}

export function mergeChannelHistoryPage(target: ChannelViewTarget, page: ChannelHistoryPage): void {
	if (
		page.databaseId !== target.databaseId ||
		page.projectRoot !== target.projectRoot ||
		page.topic !== target.topic
	)
		throw new Error("Channel history identity mismatch");
	const current = getChannelHistorySnapshot(target);
	const frontier =
		current.frontier &&
		(page.direction === "older" || BigInt(current.frontier) >= BigInt(page.coveredThrough))
			? current.frontier
			: page.coveredThrough;
	publish(target, {
		...current,
		messages:
			page.direction === "older"
				? combine(page.messages, current.messages)
				: combine(current.messages, page.messages),
		frontier,
		page: page.direction === "older" && current.page ? current.page : page,
		...(page.direction === "older" ? { olderCursor: page.nextCursor } : { newerCursor: page.nextCursor }),
	});
}
