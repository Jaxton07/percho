// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { create } from "zustand";

const fixture = vi.hoisted(() => ({
	config: vi.fn(),
	query: vi.fn(),
	subscribe: vi.fn(),
	listener: undefined as
		| undefined
		| ((event: { kind: "messages" | "directory" | "availability"; databaseId: string | null }) => void),
}));
vi.mock("./channel-api", () => ({
	channelApi: () => ({
		getChannelWatchConfig: fixture.config,
		getChannelDirectory: fixture.query,
		onChannelDataChanged: fixture.subscribe,
	}),
}));
vi.mock("../../stores/settings", () => ({ getSettingsStore: () => ({ subscribe: () => () => {} }) }));
vi.mock("../../stores/remote-connection", () => ({
	useRemoteConnectionStore: create(() => ({ status: { state: "disconnected" } })),
}));
vi.mock("../../stores/channel-navigation", () => ({
	useChannelNavigation: create(() => ({ sidebarMode: "sessions" })),
}));
vi.mock("../../stores/ui-preferences", () => ({
	useUiPreferencesStore: create(() => ({ sidebarCollapsed: false })),
}));

import { useChannelNavigation } from "../../stores/channel-navigation";
import { useUiPreferencesStore } from "../../stores/ui-preferences";
import { type DirectoryFilter, useChannelDirectory } from "./use-channel-directory";

function FilterFixture({ filter }: { filter: DirectoryFilter }) {
	const { groups } = useChannelDirectory(filter);
	return (
		<div>
			{groups.flatMap((group) => group.entries.map((entry) => entry.topic)).join(",")}|
			{groups
				.map((group) => group.error)
				.filter(Boolean)
				.join(",")}
		</div>
	);
}

let directory: ReturnType<typeof useChannelDirectory>;
function DirectoryFixture() {
	directory = useChannelDirectory("active");
	return null;
}

it("retries initial config and clears a directory error after a successful refresh", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	useChannelNavigation.setState({ sidebarMode: "channels" });
	fixture.config
		.mockReset()
		.mockRejectedValueOnce(new Error("config failed"))
		.mockResolvedValue({ enabled: true });
	fixture.query.mockReset().mockRejectedValueOnce(new Error("query failed")).mockResolvedValue(activePage);
	fixture.subscribe.mockImplementation((listener) => {
		fixture.listener = listener;
		return () => {};
	});
	const host = document.createElement("div"),
		root = createRoot(host);
	try {
		await act(async () => root.render(<DirectoryFixture />));
		expect(directory.groups[0]?.error).toContain("config failed");
		const group = directory.groups[0];
		if (!group) throw new Error("Missing directory group");
		await act(async () => directory.retry(group));
		expect(directory.groups[0]?.error).toContain("query failed");
		await act(async () => fixture.listener?.({ kind: "messages", databaseId: null }));
		expect(directory.groups[0]?.error).toBeUndefined();
		expect(directory.groups[0]?.entries[0]?.topic).toBe("active-topic");
	} finally {
		await act(async () => root.unmount());
		useChannelNavigation.setState({ sidebarMode: "sessions" });
	}
});

function Fixture() {
	const { groups } = useChannelDirectory("active");
	return <div>{groups[0]?.enabled ? "enabled" : "disabled"}</div>;
}
afterEach(() => {
	vi.unstubAllGlobals();
	vi.clearAllMocks();
});
it("keeps the initial availability result through hidden sidebar preference changes", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	useChannelNavigation.setState({ sidebarMode: "sessions" });
	useUiPreferencesStore.setState({ sidebarCollapsed: false });
	let resolveConfig!: (value: { enabled: boolean }) => void;
	fixture.config.mockReset().mockReturnValue(
		new Promise((resolve) => {
			resolveConfig = resolve;
		}),
	);
	fixture.query.mockReset();
	fixture.subscribe.mockClear();
	const host = document.createElement("div"),
		root = createRoot(host);
	try {
		await act(async () => root.render(<Fixture />));
		await act(async () => {
			useUiPreferencesStore.setState({ sidebarCollapsed: true });
			useUiPreferencesStore.setState({ sidebarCollapsed: false });
			resolveConfig({ enabled: true });
		});
		expect(host.textContent).toBe("enabled");
		expect(fixture.query).not.toHaveBeenCalled();
		expect(fixture.subscribe).not.toHaveBeenCalled();
	} finally {
		await act(async () => root.unmount());
		useUiPreferencesStore.setState({ sidebarCollapsed: false });
	}
});

it("loads only config while hidden, then subscribes before the visible snapshot and refreshes unknown databases", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	fixture.config.mockResolvedValue({ enabled: true });
	fixture.query.mockResolvedValue({ databaseId: null, channels: [] });
	fixture.subscribe.mockImplementation((listener) => {
		fixture.listener = listener;
		return () => {
			fixture.listener = undefined;
		};
	});
	const host = document.createElement("div");
	const root = createRoot(host);
	await act(async () => {
		root.render(<Fixture />);
	});
	expect(host.textContent).toBe("enabled");
	expect(fixture.query).not.toHaveBeenCalled();
	await act(async () => {
		useChannelNavigation.setState({ sidebarMode: "channels" });
	});
	expect(fixture.subscribe).toHaveBeenCalledTimes(1);
	expect(fixture.subscribe.mock.invocationCallOrder[0]).toBeLessThan(
		fixture.query.mock.invocationCallOrder[0]!,
	);
	expect(fixture.query).toHaveBeenCalledTimes(1);
	await act(async () => {
		fixture.listener?.({ kind: "messages", databaseId: null });
	});
	expect(fixture.query).toHaveBeenCalledTimes(2);
	await act(async () => {
		useChannelNavigation.setState({ sidebarMode: "sessions" });
	});
	expect(fixture.listener).toBeUndefined();
	await act(async () => {
		root.unmount();
	});
});

const activePage = {
	databaseId: "filter-db",
	channels: [
		{
			databaseId: "filter-db",
			projectRoot: "/project",
			topic: "active-topic",
			subscriberCount: 1,
			archived: false,
			lastMessageAt: null,
		},
	],
};

it("never relabels active entries as archived while the new query is pending or fails", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	useChannelNavigation.setState({ sidebarMode: "channels" });
	fixture.config.mockResolvedValue({ enabled: true });
	let rejectQuery: (reason: Error) => void = () => {
		throw new Error("Archived request did not start");
	};
	fixture.query.mockReset().mockImplementation(({ filter }) =>
		filter === "active"
			? Promise.resolve(activePage)
			: new Promise((_, reject) => {
					rejectQuery = reject;
				}),
	);
	const host = document.createElement("div"),
		root = createRoot(host);
	try {
		await act(async () => root.render(<FilterFixture filter="active" />));
		expect(host.textContent).toContain("active-topic");
		await act(async () => root.render(<FilterFixture filter="archived" />));
		expect(host.textContent).not.toContain("active-topic");
		await act(async () => rejectQuery(new Error("directory unavailable")));
		expect(host.textContent).toContain("directory unavailable");
		expect(host.textContent).not.toContain("active-topic");
	} finally {
		await act(async () => root.unmount());
		useChannelNavigation.setState({ sidebarMode: "sessions" });
	}
});

it("does not reuse a different-filter snapshot when hidden and then unable to reconnect", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	useChannelNavigation.setState({ sidebarMode: "channels" });
	fixture.config.mockResolvedValue({ enabled: true });
	fixture.query.mockReset().mockResolvedValue(activePage);
	const host = document.createElement("div"),
		root = createRoot(host);
	try {
		await act(async () => root.render(<FilterFixture filter="active" />));
		expect(host.textContent).toContain("active-topic");
		await act(async () => useChannelNavigation.setState({ sidebarMode: "sessions" }));
		await act(async () => root.render(<FilterFixture filter="archived" />));
		expect(host.textContent).not.toContain("active-topic");
		fixture.config.mockRejectedValue(new Error("environment offline"));
		await act(async () => useChannelNavigation.setState({ sidebarMode: "channels" }));
		expect(host.textContent).toContain("environment offline");
		expect(host.textContent).not.toContain("active-topic");
	} finally {
		await act(async () => root.unmount());
		useChannelNavigation.setState({ sidebarMode: "sessions" });
	}
});
