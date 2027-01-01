// @vitest-environment happy-dom
import type { UiPluginFeedEvent } from "@percho/shared";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

const pi = vi.hoisted(() => ({
	uiPluginsWatchFeed: vi.fn<({ subscriptionId }: { subscriptionId: string }) => Promise<void>>(),
	uiPluginsUnwatchFeed: vi.fn<({ subscriptionId }: { subscriptionId: string }) => Promise<void>>(),
	onUiPluginFeedChanged: vi.fn<(handler: (event: UiPluginFeedEvent) => void) => () => void>(),
}));
vi.mock("../api", () => ({ getPi: () => pi }));

import { usePluginFeed } from "./plugin-feed";
import { PluginNameContext } from "./plugin-state";

function Feed() {
	const snapshot = usePluginFeed("jobs");
	return <span>{snapshot.status === "ready" ? String(snapshot.data.task) : snapshot.status}</span>;
}

it("shares a feed within one plugin and never applies an old installation's events to a new mount", async () => {
	(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
	pi.uiPluginsWatchFeed.mockResolvedValue(undefined);
	pi.uiPluginsUnwatchFeed.mockResolvedValue(undefined);
	const listeners = new Set<(event: UiPluginFeedEvent) => void>();
	pi.onUiPluginFeedChanged.mockImplementation((callback) => {
		listeners.add(callback);
		return () => listeners.delete(callback);
	});
	const rootNode = document.createElement("div");
	const root = createRoot(rootNode);
	const render = (visible: boolean) =>
		act(async () =>
			root.render(
				visible ? (
					<PluginNameContext.Provider value="jobs">
						<Feed />
						<Feed />
					</PluginNameContext.Provider>
				) : null,
			),
		);
	const publish = (subscriptionId: string, task: string) =>
		act(() => {
			for (const onEvent of listeners)
				onEvent({ subscriptionId, snapshot: { status: "ready", data: { task }, updatedAt: 1 } });
		});
	try {
		await render(true);
		expect(rootNode.textContent).toBe("loadingloading");
		expect(pi.uiPluginsWatchFeed).toHaveBeenCalledTimes(1);
		const first = pi.uiPluginsWatchFeed.mock.lastCall?.[0].subscriptionId ?? "";
		publish(first, "running");
		expect(rootNode.textContent).toBe("runningrunning");
		await render(false);
		expect(pi.uiPluginsUnwatchFeed).toHaveBeenCalledWith({ subscriptionId: first });
		await render(true);
		const second = pi.uiPluginsWatchFeed.mock.lastCall?.[0].subscriptionId ?? "";
		publish(first, "old");
		expect(rootNode.textContent).toBe("loadingloading");
		publish(second, "new");
		expect(rootNode.textContent).toBe("newnew");
	} finally {
		await act(async () => root.unmount());
	}
});
