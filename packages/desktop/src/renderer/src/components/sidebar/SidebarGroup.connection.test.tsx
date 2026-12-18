// @vitest-environment happy-dom
import {
	environmentEntityKey,
	environmentKey,
	type RemoteConnectionStatus,
	type SessionMeta,
} from "@percho/shared";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SidebarGroup as Group } from "../../lib/sidebar-groups";
import { useChannelNavigation } from "../../stores/channel-navigation";
import { useRemoteConnectionStore } from "../../stores/remote-connection";
import { sessionCatalogPageKey, useSessionCatalogStore } from "../../stores/session-catalog";
import { useSessionsStore } from "../../stores/sessions";
import { useLocalSettingsStore } from "../../stores/settings";
import { useUiPreferencesStore } from "../../stores/ui-preferences";
import { SidebarGroup } from "./SidebarGroup";
import type { SidebarBatching } from "./useSidebarBatching";

const api = vi.hoisted(() => ({ querySessionCatalog: vi.fn(), remoteConnect: vi.fn() }));
vi.mock("../../environment-api", () => ({ getExecutionApi: () => api }));
vi.mock("../../api", () => ({ getPi: () => api }));
vi.mock("../../i18n", () => ({ useT: () => (key: string) => key }));
vi.mock("./SessionMenu", () => ({ useSessionMenu: () => ({ open: vi.fn(), element: null }) }));

const environment = { kind: "ssh", connectionId: "host", environmentId: "one" } as const;
const other = { kind: "ssh", connectionId: "host", environmentId: "two" } as const;
const cwd = environmentEntityKey(environment, "/project");
const query = { cwd, archived: false, limit: 6 };
const group: Group = {
	key: cwd,
	cwd,
	kind: "project",
	label: "project",
	sessionCount: 0,
	sessions: [],
	expanded: true,
};
const batching: SidebarBatching = {
	searching: false,
	isExpanded: () => true,
	moreClicks: () => 0,
	showMore: vi.fn(),
	toggleGroup: vi.fn(),
	forget: vi.fn(),
};
const session = (name: string): SessionMeta => ({
	sessionId: environmentEntityKey(environment, name),
	cwd,
	name,
	sessionFile: `/project/${name}.jsonl`,
	createdAt: 1,
	messageCount: 1,
	active: false,
});
const result = (name: string, nextCursor?: string) => ({
	sessions: [session(name)],
	revision: "1",
	complete: false,
	errors: 0,
	nextCursor,
});
let container: HTMLDivElement;
let root: Root;

function status(
	state: "connected" | "disconnected",
	env: NonNullable<RemoteConnectionStatus["environment"]> = environment,
) {
	useRemoteConnectionStore.setState({
		status: { revision: 1, state, environment: env, connectionId: env.connectionId },
		sessionRecovery: state === "connected" ? { environment: env, state: "ready" } : null,
	});
}
async function render(expanded = true) {
	await act(async () =>
		root.render(
			<SidebarGroup
				group={group}
				activeSessionId={null}
				batching={{ ...batching, isExpanded: () => expanded }}
				paging={{ search: "", verified: [], pinnedSessions: [] }}
			/>,
		),
	);
}
async function cache(name: string, nextCursor?: string, error = false) {
	api.querySessionCatalog.mockResolvedValueOnce(result(name, nextCursor));
	await useSessionCatalogStore.getState().loadPage(environment, query);
	if (error) {
		api.querySessionCatalog.mockRejectedValueOnce(new Error("offline"));
		await useSessionCatalogStore.getState().loadPage(environment, query);
	}
	api.querySessionCatalog.mockClear();
}
function dialogButton(label: string) {
	return [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((el) =>
		el.textContent?.includes(label),
	);
}
async function openStatus() {
	const trigger = container.querySelector<HTMLButtonElement>("[data-sidebar-status]");
	expect(trigger).not.toBeNull();
	await act(() => trigger?.click());
}
function expectOnlyOffline() {
	expect(container.querySelector("[data-remote-cloud-state]")?.getAttribute("data-remote-cloud-state")).toBe(
		"offline",
	);
	expect(container.textContent).not.toContain("sidebar.catalogOffline");
	expect(container.textContent).not.toContain("sidebar.catalogPartial");
	expect(container.textContent).not.toContain("sidebar.catalogRetry");
	expect(container.textContent).not.toContain("sidebar.catalogLoading");
}

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	vi.spyOn(window, "matchMedia").mockReturnValue({ matches: true } as MediaQueryList);
	vi.resetAllMocks();
	useSessionCatalogStore.getState().clear();
	useSessionsStore.setState({ sessions: [] });
	useChannelNavigation.setState({ sidebarMode: "sessions" });
	useUiPreferencesStore.setState({ sidebarCollapsed: false });
	useLocalSettingsStore.setState({ open: false, remoteManagement: null });
	useRemoteConnectionStore.setState({
		catalog: {
			epoch: "test",
			revision: 1,
			lastSuccessfulConnectionId: "host",
			records: [
				{
					connectionId: "host",
					revision: 1,
					alias: "test-host",
					binding: { environmentId: "one", uid: 1, canonicalAgentDir: "/agent" },
				},
			],
		},
	});
	status("disconnected");
	container = document.createElement("div");
	document.body.append(container);
	root = createRoot(container);
});
afterEach(async () => {
	await act(() => root.unmount());
	container.remove();
	useSessionCatalogStore.getState().clear();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

it("keeps a cached empty search visible after disconnecting", async () => {
	const searchQuery = { ...query, search: "missing" };
	api.querySessionCatalog.mockResolvedValueOnce({ sessions: [], revision: "1", complete: true, errors: 0 });
	await useSessionCatalogStore.getState().loadPage(environment, searchQuery);
	await act(async () =>
		root.render(
			<SidebarGroup
				group={group}
				activeSessionId={null}
				batching={batching}
				paging={{ search: "missing", verified: [], pinnedSessions: [] }}
			/>,
		),
	);
	expectOnlyOffline();
	await openStatus();
	expect(dialogButton("remote.ux.details")).toBeUndefined();
});

it.each([true, false])("allows continuation of an empty page (has a later match: %s)", async (match) => {
	status("connected");
	api.querySessionCatalog
		.mockResolvedValueOnce({ sessions: [], revision: "1", complete: true, errors: 0, nextCursor: "next" })
		.mockResolvedValueOnce({
			...result("needle"),
			sessions: match ? [session("needle")] : [],
			complete: true,
		});
	await act(async () =>
		root.render(
			<SidebarGroup
				group={group}
				activeSessionId={null}
				batching={batching}
				paging={{ search: "needle", verified: [], pinnedSessions: [] }}
			/>,
		),
	);
	expect(container.textContent).not.toContain("sidebar.noSessions");
	const more = container.querySelector<HTMLButtonElement>("[data-sidebar-show-more]");
	expect(more?.disabled).toBe(false);
	await act(async () => more?.click());
	if (match) expect(container.textContent).toContain("needle");
	else expect(container.querySelector("[data-sidebar-group-key]")).toBeNull();
});

it("offline initially does not query or show partial, retry or loading", async () => {
	await render();
	expect(api.querySessionCatalog).not.toHaveBeenCalled();
	expectOnlyOffline();
});

it("retains cached rows and cursor, disables more and has no offline settings action", async () => {
	await cache("cached", "next", true);
	await render();
	expectOnlyOffline();
	expect(container.textContent).toContain("cached");
	expect(
		useSessionCatalogStore.getState().byEnvironment[environmentKey(environment)]?.pages[
			sessionCatalogPageKey(query)
		]?.nextCursor,
	).toBe("next");
	expect(container.querySelector<HTMLButtonElement>("[data-sidebar-show-more]")?.disabled).toBe(true);
	await openStatus();
	expect(dialogButton("remote.ux.details")).toBeUndefined();
	expect(useLocalSettingsStore.getState().open).toBe(false);
	expect(api.remoteConnect).not.toHaveBeenCalled();
	expect(api.querySessionCatalog).not.toHaveBeenCalled();
});

it("retries the bound SSH connection from a collapsed project after the automatic attempts stop", async () => {
	const failed = {
		state: "error",
		revision: 2,
		epoch: "test",
		generation: 5,
		connectionId: "host",
		environment,
		errorKind: "network",
		error: "Connection timed out",
	} satisfies RemoteConnectionStatus;
	useRemoteConnectionStore.setState({ status: failed });
	let finish!: (status: RemoteConnectionStatus) => void;
	api.remoteConnect.mockReturnValueOnce(
		new Promise((resolve) => {
			finish = resolve;
		}),
	);
	await render(false);
	await openStatus();
	const reconnect = dialogButton("remote.ux.reconnect");
	expect(reconnect).toBeDefined();
	await act(async () => {
		reconnect?.click();
		reconnect?.click();
	});
	expect(api.remoteConnect).toHaveBeenCalledExactlyOnceWith({
		epoch: "test",
		generation: 5,
		connectionId: "host",
	});
	expect(useLocalSettingsStore.getState().open).toBe(false);
	expect(api.querySessionCatalog).not.toHaveBeenCalled();
	expect(batching.toggleGroup).not.toHaveBeenCalled();
	await act(async () => finish({ ...failed, revision: 3, state: "reconnecting" }));
	expect(dialogButton("remote.ux.reconnect")).toBeUndefined();
});

it("retries the project from its cloud without changing another active SSH connection", async () => {
	const active = { kind: "ssh", connectionId: "second", environmentId: "other" } as const;
	const second: RemoteConnectionStatus = {
		state: "connected",
		revision: 2,
		epoch: "test",
		generation: 6,
		connectionId: active.connectionId,
		environment: active,
	};
	const failed: RemoteConnectionStatus = {
		state: "error",
		revision: 1,
		epoch: "test",
		generation: 3,
		connectionId: "host",
		environment,
		errorKind: "network",
		error: "Connection timed out",
	};
	useRemoteConnectionStore.setState({ status: { ...second, connections: { host: failed, second } } });
	api.remoteConnect.mockResolvedValueOnce({
		...second,
		revision: 3,
		connections: { host: { ...failed, state: "reconnecting" }, second },
	});
	await render(false);
	await openStatus();
	const reconnect = dialogButton("remote.ux.reconnect");
	expect(reconnect).toBeDefined();
	await act(async () => reconnect?.click());
	expect(api.remoteConnect).toHaveBeenCalledExactlyOnceWith({
		epoch: "test",
		generation: 3,
		connectionId: "host",
	});
	expect(useLocalSettingsStore.getState().open).toBe(false);
	expect(useRemoteConnectionStore.getState().status.connections?.second).toEqual(second);
});

it.each(["authentication", "hostKey"] as const)(
	"does not offer a blind reconnect for %s",
	async (errorKind) => {
		useRemoteConnectionStore.setState({
			status: { state: "error", revision: 2, connectionId: "host", environment, errorKind },
		});
		await render(false);
		await openStatus();
		expect(dialogButton("remote.ux.reconnect")).toBeUndefined();
	},
);

it("refreshes a cached error page when the same environment reconnects", async () => {
	await cache("old", undefined, true);
	await render();
	expectOnlyOffline();
	api.querySessionCatalog.mockResolvedValueOnce({ ...result("fresh"), complete: true });
	await act(async () => status("connected"));
	expect(api.querySessionCatalog).toHaveBeenCalledTimes(1);
	expect(api.querySessionCatalog).toHaveBeenCalledWith({ query });
	expect(container.textContent).toContain("fresh");
	expect(container.textContent).not.toContain("old");
	expect(container.textContent).not.toContain("sidebar.catalogRetry");
});

it("preserves loaded pages when reconnecting and reopening an expanded group", async () => {
	vi.spyOn(batching, "moreClicks").mockReturnValue(1);
	const rows = Array.from({ length: 22 }, (_, index) => session(`cached-${index}`));
	const head = { ...result("unused", "next"), sessions: rows.slice(0, 6) };
	const tail = { ...result("unused", "more"), sessions: rows.slice(6) };
	api.querySessionCatalog.mockResolvedValueOnce(head).mockResolvedValueOnce(tail);
	await useSessionCatalogStore.getState().loadPage(environment, query);
	await useSessionCatalogStore.getState().loadPage(environment, query, true);
	api.querySessionCatalog.mockClear();
	await render();
	api.querySessionCatalog.mockResolvedValueOnce(head).mockResolvedValueOnce(tail);
	await act(async () => status("connected"));
	expect(container.querySelectorAll("[data-session-id]")).toHaveLength(22);
	expect(api.querySessionCatalog).toHaveBeenCalledTimes(2);
	await render(false);
	api.querySessionCatalog.mockClear();
	api.querySessionCatalog.mockResolvedValueOnce(head).mockResolvedValueOnce(tail);
	await render(true);
	expect(container.querySelectorAll("[data-session-id]")).toHaveLength(22);
	expect(api.querySessionCatalog).toHaveBeenCalledTimes(2);
});

it("treats a connection to a different environment as offline", async () => {
	status("connected", other);
	await render();
	expect(api.querySessionCatalog).not.toHaveBeenCalled();
	expectOnlyOffline();
});

it("shows only retry for an online error, not partial", async () => {
	await cache("cached", undefined, true);
	status("connected");
	api.querySessionCatalog.mockRejectedValueOnce(new Error("offline"));
	await render();
	expect(container.querySelector("[data-remote-cloud-state]")?.getAttribute("data-remote-cloud-state")).toBe(
		"stale",
	);
	expect(container.textContent).not.toContain("sidebar.catalogRetry");
	expect(container.textContent).not.toContain("sidebar.catalogPartial");
	expect(container.textContent).not.toContain("sidebar.catalogOffline");
	expect(container.textContent).not.toContain("sidebar.catalogLoading");
	await openStatus();
	const retry = dialogButton("sidebarFeedback.retry");
	expect(retry).toBeDefined();
	api.querySessionCatalog.mockResolvedValueOnce({ ...result("recovered"), complete: true });
	await act(async () => retry?.click());
	expect(container.textContent).toContain("recovered");
});

it("can explicitly read an unconfirmed collapsed project without expanding or connecting", async () => {
	status("connected");
	await render(false);
	expect(api.querySessionCatalog).not.toHaveBeenCalled();
	await openStatus();
	expect(api.querySessionCatalog).not.toHaveBeenCalled();
	const retry = dialogButton("sidebarFeedback.retry");
	expect(retry).toBeDefined();
	expect(retry?.disabled).toBe(false);
	api.querySessionCatalog.mockResolvedValueOnce({ ...result("confirmed"), complete: true });
	await act(async () => retry?.click());
	expect(api.querySessionCatalog).toHaveBeenCalledTimes(1);
	expect(api.remoteConnect).not.toHaveBeenCalled();
	expect(container.querySelector("[data-remote-cloud-state]")?.getAttribute("data-remote-cloud-state")).toBe(
		"connected",
	);
	expect(container.querySelector("[data-sidebar-group-content]")?.getAttribute("aria-hidden")).toBe("true");
	expect(batching.toggleGroup).not.toHaveBeenCalled();
});
