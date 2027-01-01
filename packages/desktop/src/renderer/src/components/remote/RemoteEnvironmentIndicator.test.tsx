// @vitest-environment happy-dom
import type { RemoteConnectionStatus } from "@percho/shared";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useChannelNavigation } from "../../stores/channel-navigation";
import { useRemoteConnectionStore } from "../../stores/remote-connection";
import { useLocalSettingsStore } from "../../stores/settings";
import { useUiPreferencesStore } from "../../stores/ui-preferences";
import { ProjectRow } from "../sidebar/ProjectRow";
import type { SidebarSessionPaging } from "../sidebar/SidebarSessionList";
import { RemoteEnvironmentIndicator } from "./RemoteEnvironmentIndicator";

vi.mock("../../i18n", () => ({ useT: () => (key: string) => key }));
const remote = { kind: "ssh", connectionId: "server", environmentId: "env" } as const;
let host: HTMLDivElement;
let root: Root;
const retry = vi.fn();
const directory = (patch: Partial<SidebarSessionPaging> = {}): SidebarSessionPaging => ({
	loading: false,
	partial: false,
	onRetry: retry,
	...patch,
});
async function render(status = directory()) {
	await act(() => root.render(<RemoteEnvironmentIndicator environment={remote} directory={status} />));
}
const button = () => host.querySelector<HTMLButtonElement>("[data-sidebar-status]");
const cloud = () => host.querySelector("[data-remote-cloud-state]")?.getAttribute("data-remote-cloud-state");
async function click(element: HTMLElement | null) {
	expect(element).not.toBeNull();
	await act(async () => element?.click());
}
beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	vi.clearAllMocks();
	useChannelNavigation.setState({ sidebarMode: "sessions" });
	useUiPreferencesStore.setState({ sidebarCollapsed: false });
	useLocalSettingsStore.setState({ open: false, remoteManagement: null });
	useRemoteConnectionStore.setState({
		sessionRecovery: { state: "ready", environment: remote },
		status: { state: "connected", revision: 1, connectionId: "server", environment: remote },
		catalog: {
			epoch: "test",
			revision: 1,
			lastSuccessfulConnectionId: "server",
			records: [
				{
					connectionId: "server",
					revision: 1,
					alias: "dev-server",
					binding: { environmentId: "env", uid: 1, canonicalAgentDir: "/agent" },
				},
			],
		},
	});
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
});
afterEach(async () => {
	await act(() => root.unmount());
	host.remove();
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

it("keeps a stale directory in the cloud, with diagnostics and retry only on demand", async () => {
	await render(directory({ error: "EIO: original diagnostic", hasContent: true, partial: true }));
	expect(cloud()).toBe("stale");
	expect(host.textContent).not.toContain("EIO");
	await click(button());
	const dialog = document.querySelector('[role="dialog"]');
	expect(dialog?.textContent).toContain("sidebarFeedback.staleDescription");
	expect(dialog?.textContent).toContain("dev-server");
	const diagnostic = dialog?.querySelector<HTMLButtonElement>('button[aria-expanded="false"]');
	expect(diagnostic).not.toBeNull();
	expect(dialog?.querySelector("pre")).toBeNull();
	await click(diagnostic ?? null);
	expect(dialog?.querySelector("pre")?.textContent).toBe("EIO: original diagnostic");
	const retryButton = [...(dialog?.querySelectorAll<HTMLButtonElement>("button") ?? [])].find(
		(element) => element.textContent === "sidebarFeedback.retry",
	);
	await click(retryButton ?? null);
	expect(retry).toHaveBeenCalledTimes(1);
	expect(cloud()).toBe("stale");
	await render(directory());
	expect(cloud()).toBe("connected");
});

it("shows session recovery without exposing its raw error or hiding the directory diagnostic and retry", async () => {
	await act(() =>
		useRemoteConnectionStore.setState({
			sessionRecovery: {
				environment: remote,
				state: "failed",
				error: "recovery EIO",
			},
		}),
	);
	await render(directory({ error: "directory EACCES", hasContent: true }));
	expect(button()?.getAttribute("aria-label")).toContain("remote.availability.syncFailed");
	await click(button());
	const dialog = document.querySelector('[role="dialog"]');
	await click(dialog?.querySelector('button[aria-expanded="false"]') ?? null);
	expect(dialog?.textContent).toContain("remote.availability.syncFailedHint");
	expect(dialog?.textContent).not.toContain("recovery EIO");
	expect(dialog?.querySelector("pre")?.textContent).toContain("directory EACCES");
	const retryButton = [...(dialog?.querySelectorAll<HTMLButtonElement>("button") ?? [])].find(
		(element) => element.textContent === "sidebarFeedback.retry",
	);
	await click(retryButton ?? null);
	expect(retry).toHaveBeenCalledTimes(1);
	await act(() =>
		useRemoteConnectionStore.setState({
			sessionRecovery: { environment: remote, state: "recovering", error: "recovery EIO" },
		}),
	);
	expect(button()?.getAttribute("aria-label")).toContain("remote.availability.syncing");
	await act(() =>
		useRemoteConnectionStore.setState({ sessionRecovery: { environment: remote, state: "ready" } }),
	);
	expect(button()?.getAttribute("aria-label")).toContain("sidebarFeedback.staleTitle");
	await render();
	expect(cloud()).toBe("connected");
});

it("shows a passive connected cloud with a hover summary", async () => {
	await render();
	expect(cloud()).toBe("connected");
	expect(button()).toBeNull();
	const indicator = host.querySelector<HTMLElement>("[data-remote-indicator]");
	expect(indicator?.className).toContain("size-6");
	expect(indicator?.querySelector("svg")?.getAttribute("width")).toBe("16");
	expect(indicator?.getAttribute("aria-label")).toContain("dev-server");
	await act(() => indicator?.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })));
	expect(document.querySelector('[role="tooltip"]')?.textContent).toContain("dev-server");
	await click(indicator);
	expect(document.querySelector('[role="dialog"]')).toBeNull();
});

it("keeps a 13px passive cloud without directory status", async () => {
	await act(() => root.render(<RemoteEnvironmentIndicator environment={remote} />));
	expect(button()).toBeNull();
	expect(host.querySelector("[data-remote-indicator] svg")?.getAttribute("width")).toBe("13");
});

it("shows offline details without a settings action", async () => {
	await act(() => useRemoteConnectionStore.setState({ status: { state: "disconnected", revision: 2 } }));
	await render();
	expect(cloud()).toBe("offline");
	await click(button());
	expect(document.querySelector('[role="dialog"]')?.textContent).not.toContain("remote.ux.details");
	expect(useLocalSettingsStore.getState().open).toBe(false);
	expect(retry).not.toHaveBeenCalled();
});

it("retries only its own failed host directly while another host is online", async () => {
	const online = { kind: "ssh", connectionId: "other", environmentId: "other-env" } as const;
	const other: RemoteConnectionStatus = {
		state: "connected",
		revision: 3,
		connectionId: "other",
		environment: online,
	};
	const waiting: RemoteConnectionStatus = {
		state: "reconnecting",
		revision: 2,
		connectionId: "server",
		environment: remote,
		retryAt: Date.now() + 1000,
		errorKind: "network",
		error: "ssh: timed out",
	};
	const connect = vi.fn(async () => {});
	await act(() =>
		useRemoteConnectionStore.setState({
			connect,
			status: { ...other, connections: { other, server: waiting } },
		}),
	);
	await render();
	await click(button());
	const reconnect = () =>
		[...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(
			(item) => item.textContent === "remote.ux.reconnect",
		) ?? null;
	expect(reconnect()).toBeNull();
	await act(() =>
		useRemoteConnectionStore.setState({
			status: {
				...other,
				revision: 4,
				connections: { other, server: { ...waiting, revision: 4, state: "error", retryAt: undefined } },
			},
		}),
	);
	await click(reconnect());
	expect(connect).toHaveBeenCalledExactlyOnceWith("server");
	expect(useLocalSettingsStore.getState().open).toBe(false);
	expect(retry).not.toHaveBeenCalled();
});

it("shows a retained network failure after the retry window on its bound project", async () => {
	const failure = { error: "ssh: Could not resolve hostname dev.local", errorKind: "network" as const };
	await act(() =>
		useRemoteConnectionStore.setState({
			status: {
				state: "reconnecting",
				revision: 2,
				connectionId: "server",
				environment: remote,
				retryAt: Date.now() + 1000,
				failures: { server: failure },
			},
		}),
	);
	await render();
	expect(button()?.getAttribute("aria-label")).toContain("remote.reconnecting");
	await click(button());
	expect(document.querySelector('[role="dialog"]')?.textContent).toContain("remote.availability.dnsHint");
	await act(() =>
		useRemoteConnectionStore.setState({
			status: {
				state: "error",
				revision: 3,
				connectionId: "server",
				environment: remote,
				failures: { server: failure },
			},
		}),
	);
	expect(button()?.getAttribute("aria-label")).toContain("remote.availability.unreachable");
});

it("does not attach a replacement binding's alias or error to an old project", async () => {
	await act(() =>
		useRemoteConnectionStore.setState({
			status: {
				state: "error",
				revision: 2,
				connectionId: "server",
				environment: { ...remote, environmentId: "replacement" },
				error: "other environment error",
			},
			catalog: {
				epoch: "test",
				revision: 2,
				lastSuccessfulConnectionId: null,
				records: [
					{
						connectionId: "server",
						revision: 2,
						alias: "replacement-host",
						binding: { environmentId: "replacement", uid: 2, canonicalAgentDir: "/different" },
					},
				],
			},
		}),
	);
	await render();
	expect(cloud()).toBe("offline");
	expect(button()?.getAttribute("aria-label")).toContain("remote.unavailableProject");
	expect(button()?.getAttribute("aria-label")).toContain("remote.disconnected");
	await click(button());
	expect(document.querySelector('[role="dialog"]')?.textContent).not.toContain("other environment error");
	expect(document.querySelector('[role="dialog"]')?.textContent).not.toContain("replacement-host");
});

it("cloud actions are siblings of the project toggle and survive a collapsed project", async () => {
	const toggle = vi.fn();
	await act(() =>
		root.render(
			<ProjectRow
				label="api-server"
				kind="project"
				environment={remote}
				expanded={false}
				directoryStatus={directory({ error: "read failed" })}
				onToggle={toggle}
				onNewSession={vi.fn()}
			/>,
		),
	);
	expect(cloud()).toBe("error");
	expect(button()?.parentElement?.closest("button")).toBeNull();
	await click(button());
	expect(document.querySelector('[role="dialog"]')).not.toBeNull();
	expect(toggle).not.toHaveBeenCalled();
	const projectButton = host.querySelector<HTMLButtonElement>('button[title="api-server"]');
	await click(projectButton);
	expect(toggle).toHaveBeenCalledTimes(1);
});

it("shows delayed directory activity without resetting the request start", async () => {
	vi.useFakeTimers();
	const status = directory({ loading: true, loadingStartedAt: Date.now(), partial: true });
	await render(status);
	expect(cloud()).toBe("stale");
	await act(() => vi.advanceTimersByTime(1999));
	expect(cloud()).not.toBe("loading");
	await act(() => vi.advanceTimersByTime(1));
	expect(cloud()).toBe("loading");
	await render(status);
	expect(cloud()).toBe("loading");
});

it("does not treat a restored connection as a confirmed directory snapshot", async () => {
	await render(directory({ hasSnapshot: false }));
	expect(cloud()).toBe("stale");
	await click(button());
	expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
		"sidebarFeedback.unconfirmedDescription",
	);
	await render(directory({ hasSnapshot: true }));
	expect(cloud()).toBe("connected");
});

it("retains the previous directory diagnostic while the connection is offline", async () => {
	await act(() => useRemoteConnectionStore.setState({ status: { state: "disconnected", revision: 2 } }));
	await render(directory({ error: "previous directory EACCES", hasContent: true, hasSnapshot: true }));
	expect(cloud()).toBe("offline");
	await click(button());
	const dialog = document.querySelector('[role="dialog"]');
	const diagnostic = dialog?.querySelector<HTMLButtonElement>('button[aria-expanded="false"]');
	expect(diagnostic).not.toBeNull();
	expect(dialog?.querySelector("pre")).toBeNull();
	await click(diagnostic ?? null);
	expect(dialog?.querySelector("pre")?.textContent).toContain("previous directory EACCES");
});

it("does not turn an environment scan copied onto a partial page into project activity", async () => {
	await render(
		directory({
			partial: true,
			hasSnapshot: true,
			scan: { id: "environment-scan", startedAt: Date.now() - 3000 },
		}),
	);
	expect(cloud()).toBe("stale");
});
