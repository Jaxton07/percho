import { isUiPluginFeedId, type UiPluginFeedSnapshot } from "@percho/shared";
import { useCallback, useContext, useSyncExternalStore } from "react";
import { getPi } from "../api";
import { PluginNameContext } from "./plugin-state";

const loading: UiPluginFeedSnapshot = { status: "loading" };
const inactive: UiPluginFeedSnapshot = { status: "unavailable", reason: "inactive" };
const undeclared: UiPluginFeedSnapshot = { status: "unavailable", reason: "undeclared" };

type Feed = {
	snapshot: UiPluginFeedSnapshot;
	listeners: Set<() => void>;
	stop: () => void;
};
const feeds = new Map<string, Feed>();

function subscribeFeed(key: string, name: string, feed: string, listener: () => void): () => void {
	let entry = feeds.get(key);
	if (!entry) {
		const pi = getPi();
		const subscriptionId = crypto.randomUUID();
		const active: Feed = {
			snapshot: loading,
			listeners: new Set(),
			stop: () => {
				off();
				void pi.uiPluginsUnwatchFeed({ subscriptionId }).catch(() => {});
			},
		};
		const publish = (snapshot: UiPluginFeedSnapshot) => {
			if (feeds.get(key) !== active) return;
			active.snapshot = snapshot;
			for (const onChange of active.listeners) onChange();
		};
		const off = pi.onUiPluginFeedChanged((event) => {
			if (event.subscriptionId === subscriptionId) publish(event.snapshot);
		});
		feeds.set(key, active);
		entry = active;
		void pi.uiPluginsWatchFeed({ name, feed, subscriptionId }).catch(() => {
			publish({ status: "unavailable", reason: "watchUnavailable" });
		});
	}
	entry.listeners.add(listener);
	return () => {
		entry.listeners.delete(listener);
		if (entry.listeners.size || feeds.get(key) !== entry) return;
		feeds.delete(key);
		entry.stop();
	};
}

/** Subscribe only to a declared feed of the enclosing plugin, not a filesystem path. */
export function usePluginFeed(feed: string): UiPluginFeedSnapshot {
	const name = useContext(PluginNameContext);
	const key = name && isUiPluginFeedId(feed) ? `${name}:${feed}` : null;
	const subscribe = useCallback(
		(listener: () => void) => (key && name ? subscribeFeed(key, name, feed, listener) : () => {}),
		[key, name, feed],
	);
	const getSnapshot = () => (key ? (feeds.get(key)?.snapshot ?? loading) : name ? undeclared : inactive);
	return useSyncExternalStore(subscribe, getSnapshot);
}
