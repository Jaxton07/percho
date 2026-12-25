// @vitest-environment happy-dom
import {
	type CatalogPackage,
	type CatalogSnapshot,
	environmentEntityKey,
	NPM_NOT_FOUND_SENTINEL,
	type PackageInventory,
} from "@percho/shared";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
	getPackageInventory: vi.fn(
		async (): Promise<PackageInventory> => ({
			packages: [
				{
					id: "demo",
					name: "demo",
					description: "A package",
					types: ["skill"],
					kind: "package",
					status: "installed",
					source: "npm:demo",
					scope: "user",
					installedVersion: "1.0.0",
					declarations: ["npm:demo"],
				},
			],
		}),
	),
	ensureProjectTrust: vi.fn(async () => true),
	getLoadedResources: vi.fn(async () => ({
		skills: [],
		skillDiagnostics: [],
		extensions: [
			{
				name: "demo entry",
				path: "/agent/demo/index.js",
				scope: "user" as const,
				source: "npm:demo",
				hidden: false,
				toolsCount: 1,
				tools: ["demo_tool"],
				commands: [],
				flagsCount: 0,
				shortcutsCount: 0,
			},
		],
		extensionErrors: [{ path: "/agent/demo/broken.js", error: "broken entry", level: "error" as const }],
	})),
	getBuiltinCapabilities: vi.fn(async () => [
		{ id: "builtin", name: "Built in", description: "Capability", available: false, reason: "Unsupported" },
	]),
	checkPackageUpdates: vi.fn(async () => []),
	listModels: vi.fn(async () => []),
	updatePackage: vi.fn(() => new Promise(() => {})),
	removePackage: vi.fn(async () => {}),
}));
const desktopCatalog = vi.hoisted(() => ({
	getPackageCatalog: vi.fn(async (): Promise<CatalogSnapshot | null> => null),
	refreshPackageCatalog: vi.fn(async (): Promise<CatalogSnapshot | null> => null),
}));
vi.mock("../../../environment-api", () => ({ getExecutionApi: () => api }));
vi.mock("../../../i18n", () => ({
	useI18nStore: (select: (state: { language: string }) => unknown) => select({ language: "en" }),
	useT: () => (key: string, args?: { count?: number }) =>
		`${key}${args?.count === undefined ? "" : ` ${args.count}`}`,
}));

import { EnvironmentContext } from "../../../environment-context";
import { registerEnvironment } from "../../../environment-registry";
import { PACKAGE_CONNECTION_UNAVAILABLE, packageUpdateKey } from "../../../lib/package-updates";
import { getCatalogStore } from "../../../stores/catalog";
import { usePackageCatalogStore } from "../../../stores/package-catalog";
import { useProjectVisibilityStore } from "../../../stores/project-visibility";
import { useProjectsStore } from "../../../stores/projects";
import { useRemoteConnectionStore } from "../../../stores/remote-connection";
import { useSessionsStore } from "../../../stores/sessions";
import { ExtensionsPanel } from "./ExtensionsPanel";

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
	vi.clearAllMocks();
	useSessionsStore.setState({ sessions: [], activeSessionId: null });
	useProjectsStore.setState({ allSessions: [], addedProjects: [] });
	useProjectVisibilityStore.setState({ hiddenProjects: [] });
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	vi.stubGlobal("pi", { ...desktopCatalog, loadUiState: vi.fn(async () => ({})) });
	usePackageCatalogStore.setState({ snapshot: null, status: "idle" });
	getCatalogStore().setState({
		extensionsTab: "loaded",
		selectedProjectPath: null,
		inventory: null,
		builtins: null,
		packageUpdates: {},
		packageUpdateStates: {},
		updatingBatch: false,
		installErrors: {},
		installUnknown: {},
		installingNames: {},
		removeErrors: {},
		removingSources: {},
		inventoryLoading: false,
		inventoryError: null,
	});
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
});
afterEach(async () => {
	await act(() => root.unmount());
	host.remove();
	vi.unstubAllGlobals();
});

function combobox(label: string) {
	const trigger = host.querySelector<HTMLButtonElement>(`[role="combobox"][aria-label="${label}"]`);
	if (!trigger) throw new Error(`Missing selector: ${label}`);
	return trigger;
}

async function choose(label: string, optionLabel: string) {
	const trigger = combobox(label);
	await act(() => trigger.click());
	const menu = document.body.querySelector('[role="listbox"]');
	if (!menu) throw new Error(`Missing menu: ${label}`);
	const option = [...menu.querySelectorAll<HTMLButtonElement>('[role="option"]')].find((item) =>
		item.textContent?.includes(optionLabel),
	);
	if (!option) throw new Error(`Missing option: ${optionLabel}`);
	await act(async () => option.click());
	expect(trigger.textContent).toContain(optionLabel);
}

const communityPackage: CatalogPackage = {
	name: "demo",
	description: "Community",
	author: "Author",
	types: ["skill"],
	downloads: 10,
	updatedAt: 0,
};

function showCommunity(packages: CatalogPackage[], generatedAt = "2026-06-01T00:00:00Z") {
	getCatalogStore().setState({ extensionsTab: "browse" });
	desktopCatalog.getPackageCatalog.mockResolvedValueOnce({ generatedAt, packages });
}

it("searches and pages locally while replacing an in-flight snapshot without mixing revisions", async () => {
	const makePackages = (prefix: string, count: number, types: string[]) =>
		Array.from({ length: count }, (_, index) => ({
			...communityPackage,
			name: `${prefix}-tool-${index}`,
			description: "Search the web",
			author: "ALICE",
			types,
		}));
	showCommunity([
		...makePackages("theme", 55, ["theme"]),
		...makePackages("old", 55, ["skill"]),
		{ ...communityPackage, name: "unclassified-tool", types: [] },
	]);
	let finish!: (snapshot: CatalogSnapshot) => void;
	const refresh = new Promise<CatalogSnapshot>((resolve) => {
		finish = resolve;
	});
	desktopCatalog.refreshPackageCatalog.mockReturnValueOnce(refresh);
	await act(async () => root.render(<ExtensionsPanel />));
	const cards = () =>
		[...host.querySelectorAll("li")].map((item) => item.querySelector("button span")?.textContent);
	const click = (label: string) =>
		act(async () => {
			const button = [...host.querySelectorAll("button")].find((item) => item.textContent === label);
			if (!button) throw new Error(`Missing button: ${label}`);
			button.click();
		});
	const search = (value: string) =>
		act(() => {
			const input = host.querySelector("input");
			if (!input) throw new Error("Missing search input");
			Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
			input.dispatchEvent(new Event("input", { bubbles: true }));
		});
	expect(cards()).toEqual(makePackages("theme", 50, ["theme"]).map((pkg) => pkg.name));
	expect(host.querySelector("time")?.dateTime).toBe("2026-06-01T00:00:00Z");
	expect(
		host.querySelector('button[aria-label="settings.extensions.catalogRefreshing"]:disabled'),
	).not.toBeNull();
	await search("unclassified");
	expect(cards()).toEqual(["unclassified-tool"]);
	expect(host.querySelector("li")?.textContent).toContain("settings.extensions.type.unclassified");
	await search("  WEB\t alice   TOOL ");
	await choose("settings.extensions.card.type", "settings.extensions.type.skill");
	expect(cards()).toEqual(makePackages("old", 50, ["skill"]).map((pkg) => pkg.name));
	await click("settings.extensions.loadMore 5");
	expect(cards()).toEqual(makePackages("old", 55, ["skill"]).map((pkg) => pkg.name));
	const next = makePackages("new", 60, ["skill"]);
	await act(async () =>
		finish({
			generatedAt: "2026-06-02T00:00:00Z",
			packages: [
				...makePackages("new-theme", 50, ["theme"]),
				{ ...communityPackage, name: "not-a-match", description: "Nope", author: "Alice" },
				...next,
			],
		}),
	);
	expect(cards()).toEqual(next.map((pkg) => pkg.name));
	expect(host.querySelector("time")?.dateTime).toBe("2026-06-02T00:00:00Z");
	const refreshButton = host.querySelector('button[aria-label="settings.extensions.catalogRefresh"]');
	expect(refreshButton?.textContent).toBe("");
	expect(refreshButton?.querySelector("svg")).not.toBeNull();
	expect(refreshButton?.parentElement?.querySelector('[role="tooltip"]')?.textContent).toBe(
		"settings.extensions.catalogRefresh",
	);
	await search("not in the catalog");
	expect(host.textContent).toContain("settings.extensions.noResults");
	expect(cards()).toHaveLength(0);
	await search("   ");
	await choose("settings.extensions.card.type", "settings.extensions.type.all");
	expect(cards()).toHaveLength(50);
	await click("settings.extensions.loadMore 61");
	expect(cards()).toHaveLength(100);
	await click("settings.extensions.tab.loaded");
	await click("settings.extensions.tab.browse");
	expect(desktopCatalog.getPackageCatalog).toHaveBeenCalledOnce();
	expect(desktopCatalog.refreshPackageCatalog).toHaveBeenCalledOnce();
	await act(async () => root.render(null));
	await act(async () => root.render(<ExtensionsPanel />));
	expect(cards()).toHaveLength(50);
	expect(desktopCatalog.getPackageCatalog).toHaveBeenCalledTimes(2);
	expect(desktopCatalog.refreshPackageCatalog).toHaveBeenCalledTimes(2);
});

it("puts a full package name on the first page ahead of more popular substring matches", async () => {
	const pkg = { ...communityPackage, name: "pi-demo" };
	showCommunity([
		...Array.from({ length: 51 }, (_, i) => ({ ...pkg, name: `pi-demo-extra-${i}`, downloads: 1_000 })),
		pkg,
	]);
	await act(async () => root.render(<ExtensionsPanel />));
	expect(host.querySelector("li button span")?.textContent).toBe("pi-demo-extra-0");
	const input = host.querySelector("input");
	if (!input) throw new Error("Missing search input");
	await act(() => {
		Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, "  PI-DEMO  ");
		input.dispatchEvent(new Event("input", { bubbles: true }));
	});
	expect(host.querySelector("li button span")?.textContent).toBe("pi-demo");
	expect(host.querySelectorAll("li")).toHaveLength(50);
});

it("distinguishes an unavailable catalog from a stale saved snapshot after retry", async () => {
	getCatalogStore().setState({ extensionsTab: "browse" });
	desktopCatalog.refreshPackageCatalog.mockRejectedValueOnce(new Error("network failure"));
	await act(async () => root.render(<ExtensionsPanel />));
	expect(host.querySelector('[role="alert"]')?.textContent).toContain(
		"settings.extensions.catalogUnavailable",
	);
	expect(host.textContent).not.toContain("settings.extensions.noResults");
	desktopCatalog.getPackageCatalog.mockResolvedValueOnce({
		generatedAt: "2026-06-01T00:00:00Z",
		packages: [communityPackage],
	});
	desktopCatalog.refreshPackageCatalog.mockRejectedValueOnce(new Error("network failure"));
	const retry = host.querySelector<HTMLButtonElement>('button[aria-label="settings.extensions.retry"]');
	expect(retry).not.toBeNull();
	await act(async () => retry?.click());
	expect(host.querySelector("li")?.textContent).toContain(communityPackage.name);
	expect(host.textContent).toContain("settings.extensions.catalogStale");
	expect(host.textContent).not.toContain("settings.extensions.catalogUnavailable");
	expect(desktopCatalog.refreshPackageCatalog).toHaveBeenCalledTimes(2);
});

it("localizes known resource types in cards and details while preserving unknown types", async () => {
	showCommunity([{ ...communityPackage, types: ["extension", "skill", "custom-kind"] }]);
	await act(async () => root.render(<ExtensionsPanel />));
	expect(host.querySelector("li")?.textContent).toContain("settings.extensions.type.extension");
	expect(host.querySelector("li")?.textContent).toContain("settings.extensions.type.skill");
	expect(host.querySelector("li")?.textContent).toContain("custom-kind");
	await act(() => host.querySelector("li button")?.dispatchEvent(new MouseEvent("click", { bubbles: true })));
	let dialog = document.body.querySelector('[role="dialog"]');
	expect(dialog?.textContent).toContain("settings.extensions.type.extension");
	expect(dialog?.textContent).toContain("custom-kind");
	await act(async () => {
		[...host.querySelectorAll('[role="tab"]')]
			.find((x) => x.textContent?.includes("tab.loaded"))
			?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
	});
	expect(host.querySelector("li")?.textContent).toContain("settings.extensions.type.skill");
	await act(() => host.querySelector("li button")?.dispatchEvent(new MouseEvent("click", { bubbles: true })));
	dialog = document.body.querySelector('[role="dialog"]');
	expect(dialog?.textContent).toContain("settings.extensions.type.skill");
});

it("does not offer an executable community install while inventory is pending or failed", async () => {
	let reject!: (reason: Error) => void;
	api.getPackageInventory.mockImplementationOnce(
		() =>
			new Promise((_resolve, fail) => {
				reject = fail;
			}),
	);
	showCommunity([communityPackage]);
	await act(async () => root.render(<ExtensionsPanel />));
	const install = () =>
		[...host.querySelectorAll("button")].find((x) => x.textContent === "settings.extensions.install");
	expect(install()?.disabled).toBe(true);
	await act(async () => reject(new Error("inventory unavailable")));
	expect(host.textContent).toContain("inventory unavailable");
	expect(install()?.disabled).toBe(true);
});

it("opens the management details directly when the community package has one installation", async () => {
	showCommunity([communityPackage]);
	await act(async () => root.render(<ExtensionsPanel />));
	const manage = [...host.querySelectorAll("button")].find(
		(x) => x.textContent === "settings.extensions.installed",
	);
	expect(manage).toBeDefined();
	await act(() => manage?.click());
	const dialog = document.body.querySelector('[role="dialog"]');
	expect(dialog?.textContent).toContain("npm:demo");
	expect(dialog?.textContent).toContain("settings.extensions.uninstall");
});

it("asks which scope to manage for a community package installed twice", async () => {
	showCommunity([communityPackage]);
	await act(async () => root.render(<ExtensionsPanel />));
	const store = getCatalogStore();
	const user = store.getState().inventory?.packages[0];
	if (!user) throw new Error("Missing fixture");
	const project = { ...user, id: "project-demo", scope: "project" as const, installedVersion: "2.0.0" };
	await act(() =>
		store.setState({
			selectedProjectPath: "/project",
			inventory: { packages: [user, project], project: { path: "/project" } },
		}),
	);
	const manage = [...host.querySelectorAll("button")].find(
		(x) => x.textContent === "settings.extensions.installed",
	);
	expect(manage).toBeDefined();
	await act(() => manage?.click());
	let dialog = document.body.querySelector('[role="dialog"]');
	expect(dialog?.textContent).toContain("settings.extensions.scopeUser");
	expect(dialog?.textContent).toContain("settings.extensions.scopeProject");
	expect(dialog?.textContent).not.toContain("settings.extensions.uninstall");
	const choice = [...(dialog?.querySelectorAll("button") ?? [])].find((x) =>
		x.textContent?.includes("settings.extensions.scopeProject"),
	);
	await act(() => choice?.click());
	dialog = document.body.querySelector('[role="dialog"]');
	expect(dialog?.textContent).toContain("/project");
	expect(dialog?.textContent).toContain("2.0.0");
	const uninstall = [...(dialog?.querySelectorAll("button") ?? [])].find(
		(x) => x.textContent === "settings.extensions.uninstall",
	);
	await act(() => uninstall?.click());
	const confirm = [...(dialog?.querySelectorAll("button") ?? [])].find(
		(x) => x.textContent === "settings.extensions.confirmUninstall",
	);
	await act(async () => confirm?.click());
	expect(api.removePackage).toHaveBeenCalledWith({
		source: "npm:demo",
		scope: "project",
		projectPath: "/project",
	});
});

it("opens the status filter menu and restores focus after Escape", async () => {
	await act(async () => root.render(<ExtensionsPanel />));
	const trigger = host.querySelector<HTMLButtonElement>(
		'[role="combobox"][aria-label="settings.extensions.card.filter"]',
	);
	expect(trigger).not.toBeNull();
	await act(() => trigger?.click());
	const menu = document.body.querySelector<HTMLElement>('[role="listbox"]');
	expect(menu).not.toBeNull();
	const option = [...(menu?.querySelectorAll<HTMLElement>('[role="option"]') ?? [])].find(
		(item) => item.textContent === "settings.extensions.card.attention",
	);
	expect(option).toBeDefined();
	await act(() => option?.click());
	expect(trigger?.textContent).toContain("settings.extensions.card.attention");
	await act(() => trigger?.click());
	const reopened = document.body.querySelector<HTMLElement>('[role="listbox"]');
	expect(reopened?.querySelector('[role="option"][aria-selected="true"]')?.textContent).toBe(
		"settings.extensions.card.attention",
	);
	await act(() =>
		document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })),
	);
	expect(document.body.querySelector('[role="listbox"]')).toBeNull();
	expect(document.activeElement).toBe(trigger);
});

it("shows a matching session's loaded extension and source-specific load error", async () => {
	api.getPackageInventory.mockResolvedValueOnce({
		packages: [
			{
				id: "demo",
				name: "demo",
				description: "A package",
				types: ["skill"],
				kind: "package",
				status: "installed",
				source: "npm:demo",
				scope: "user",
				installedVersion: "1.0.0",
				declarations: ["npm:demo"],
				installedPath: "/agent/demo",
			},
		],
	});
	useSessionsStore.setState({
		activeSessionId: "s1",
		sessions: [{ sessionId: "s1", cwd: "/project", active: true } as never],
	});
	await act(async () => root.render(<ExtensionsPanel />));
	await choose("settings.extensions.card.filter", "settings.extensions.card.attention");
	expect(host.textContent).toContain("settings.extensions.card.loadError");
	expect(host.textContent).toContain("demo");
	await act(() => [...host.querySelectorAll("button")].find((x) => x.textContent?.includes("demo"))?.click());
	const dialog = document.body.querySelector('[role="dialog"]');
	expect(dialog?.textContent).toContain("demo_tool");
	expect(dialog?.textContent).toContain("broken entry");
	expect(dialog?.textContent).toContain("s1");
});

it("attributes a failed project entry only to the matching canonical project", async () => {
	api.getPackageInventory.mockResolvedValueOnce({
		packages: [
			{
				id: "demo",
				name: "demo",
				description: "",
				types: ["extension"],
				kind: "package",
				status: "installed",
				source: "npm:demo",
				scope: "project",
				installedPath: "/agent/demo",
				declarations: ["npm:demo"],
			},
		],
		project: { path: "/project" },
	});
	const resources = await api.getLoadedResources();
	api.getLoadedResources.mockResolvedValueOnce({ ...resources, extensions: [] });
	getCatalogStore().setState({ selectedProjectPath: "/project" });
	useSessionsStore.setState({
		activeSessionId: "s1",
		sessions: [{ sessionId: "s1", cwd: "/project", active: true } as never],
	});
	await act(async () => root.render(<ExtensionsPanel />));
	await act(() => [...host.querySelectorAll("button")].find((x) => x.textContent?.includes("demo"))?.click());
	const dialog = document.body.querySelector('[role="dialog"]');
	expect(dialog?.textContent).toContain("broken entry");
	expect(dialog?.textContent).toContain("/project");
	expect(dialog?.textContent).not.toContain("demo_tool");
});

it("keeps project diagnostics out of a different project's detail", async () => {
	api.getPackageInventory.mockResolvedValueOnce({
		packages: [
			{
				id: "demo",
				name: "demo",
				description: "A package",
				types: ["skill"],
				kind: "package",
				status: "installed",
				source: "npm:demo",
				scope: "project",
				installedVersion: "1.0.0",
				declarations: ["npm:demo"],
				installedPath: "/agent/demo",
			},
		],
	});
	getCatalogStore().setState({ selectedProjectPath: "/a" });
	useSessionsStore.setState({
		activeSessionId: "s1",
		sessions: [{ sessionId: "s1", cwd: "/b", active: true } as never],
	});
	await act(async () => root.render(<ExtensionsPanel />));
	await act(() => [...host.querySelectorAll("button")].find((x) => x.textContent?.includes("demo"))?.click());
	const dialog = document.body.querySelector('[role="dialog"]');
	expect(dialog?.textContent).toContain("runtimeUnknown");
	expect(dialog?.textContent).not.toContain("broken entry");
	expect(host.textContent).toContain("broken entry");
	expect(host.textContent).toContain("/b");
});

it("does not attribute a different source's loaded extension to an installation", async () => {
	const resources = await api.getLoadedResources();
	const otherSource = {
		...resources,
		extensions: resources.extensions.map((e) => ({ ...e, source: "npm:other" })),
		extensionErrors: [],
	};
	api.getLoadedResources.mockResolvedValueOnce(otherSource).mockResolvedValueOnce(otherSource);
	api.getPackageInventory.mockResolvedValueOnce({
		packages: [
			{
				id: "demo",
				name: "demo",
				description: "",
				types: ["extension"],
				kind: "package",
				status: "installed",
				source: "npm:demo",
				scope: "user",
				installedPath: "/agent/demo",
				declarations: ["npm:demo"],
			},
		],
	});
	useSessionsStore.setState({
		activeSessionId: "s1",
		sessions: [{ sessionId: "s1", cwd: "/project", active: true } as never],
	});
	await act(async () => root.render(<ExtensionsPanel />));
	await act(() => [...host.querySelectorAll("button")].find((x) => x.textContent?.includes("demo"))?.click());
	const dialog = document.body.querySelector('[role="dialog"]');
	expect(dialog?.textContent).toContain("runtimeUnknown");
	expect(dialog?.textContent).not.toContain("demo_tool");
});

it("discards a late session response after the session is closed", async () => {
	let resolve!: (value: Awaited<ReturnType<typeof api.getLoadedResources>>) => void;
	const response = await api.getLoadedResources();
	api.getLoadedResources.mockResolvedValueOnce(response);
	api.getLoadedResources.mockImplementationOnce(
		() =>
			new Promise((done) => {
				resolve = done;
			}),
	);
	useSessionsStore.setState({
		activeSessionId: "s1",
		sessions: [{ sessionId: "s1", cwd: "/project", active: true } as never],
	});
	await act(async () => root.render(<ExtensionsPanel />));
	await act(() => useSessionsStore.setState({ activeSessionId: null, sessions: [] }));
	await act(async () => resolve(response));
	expect(host.textContent).not.toContain("broken entry");
	await act(() => [...host.querySelectorAll("button")].find((x) => x.textContent?.includes("demo"))?.click());
	expect(document.body.querySelector('[role="dialog"]')?.textContent).toContain("runtimeUnknown");
});

it("does not publish an old response after switching sessions", async () => {
	let resolve!: (value: Awaited<ReturnType<typeof api.getLoadedResources>>) => void;
	const response = await api.getLoadedResources();
	api.getLoadedResources.mockResolvedValueOnce(response);
	api.getLoadedResources.mockImplementationOnce(
		() =>
			new Promise((done) => {
				resolve = done;
			}),
	);
	api.getLoadedResources.mockResolvedValueOnce({ ...response, extensions: [], extensionErrors: [] });
	useSessionsStore.setState({
		activeSessionId: "s1",
		sessions: [
			{ sessionId: "s1", cwd: "/a", active: true } as never,
			{ sessionId: "s2", cwd: "/b", active: true } as never,
		],
	});
	await act(async () => root.render(<ExtensionsPanel />));
	await act(async () => useSessionsStore.setState({ activeSessionId: "s2" }));
	await act(async () => resolve(response));
	expect(host.textContent).not.toContain("broken entry");
	await act(() => [...host.querySelectorAll("button")].find((x) => x.textContent?.includes("demo"))?.click());
	expect(document.body.querySelector('[role="dialog"]')?.textContent).toContain("runtimeUnknown");
});

it("matches canonical project identities in a remote session", async () => {
	const environment = { kind: "ssh" as const, connectionId: "project-server", environmentId: "agent" };
	const release = registerEnvironment(environment);
	const sessionId = environmentEntityKey(environment, "s1");
	const project = environmentEntityKey(environment, "/project");
	api.getPackageInventory.mockResolvedValueOnce({
		packages: [
			{
				id: "demo",
				name: "demo",
				description: "",
				types: ["extension"],
				kind: "package",
				status: "installed",
				source: "npm:demo",
				scope: "project",
				installedPath: "/agent/demo",
				declarations: ["npm:demo"],
			},
		],
		project: { path: project },
	});
	useSessionsStore.setState({
		activeSessionId: sessionId,
		sessions: [{ sessionId, cwd: project, active: true } as never],
	});
	useRemoteConnectionStore.setState({
		status: { revision: 1, state: "connected", environment, generation: 1, operations: [] },
	});
	getCatalogStore(environment).setState({ extensionsTab: "loaded", selectedProjectPath: project });
	try {
		await act(async () =>
			root.render(
				<EnvironmentContext.Provider value={environment}>
					<ExtensionsPanel />
				</EnvironmentContext.Provider>,
			),
		);
		await act(() =>
			[...host.querySelectorAll("button")].find((x) => x.textContent?.includes("demo"))?.click(),
		);
		expect(document.body.querySelector('[role="dialog"]')?.textContent).toContain("broken entry");
	} finally {
		release();
	}
});

it("rejects a late response from an old remote connection generation", async () => {
	const environment = { kind: "ssh" as const, connectionId: "snapshot-server", environmentId: "agent" };
	const release = registerEnvironment(environment);
	const sessionId = environmentEntityKey(environment, "s1");
	let resolve!: (value: Awaited<ReturnType<typeof api.getLoadedResources>>) => void;
	const response = await api.getLoadedResources();
	api.getLoadedResources.mockResolvedValueOnce(response);
	api.getLoadedResources.mockImplementationOnce(
		() =>
			new Promise((done) => {
				resolve = done;
			}),
	);
	api.getLoadedResources.mockResolvedValueOnce({ ...response, extensions: [], extensionErrors: [] });
	useSessionsStore.setState({
		activeSessionId: sessionId,
		sessions: [{ sessionId, cwd: "/project", active: true } as never],
	});
	useRemoteConnectionStore.setState({
		status: { revision: 1, state: "connected", environment, generation: 1, operations: [] },
	});
	getCatalogStore(environment).setState({ extensionsTab: "loaded" });
	try {
		await act(async () =>
			root.render(
				<EnvironmentContext.Provider value={environment}>
					<ExtensionsPanel />
				</EnvironmentContext.Provider>,
			),
		);
		await act(async () =>
			useRemoteConnectionStore.setState({
				status: { revision: 2, state: "connected", environment, generation: 2, operations: [] },
			}),
		);
		await act(async () => resolve(response));
		expect(host.textContent).not.toContain("broken entry");
	} finally {
		release();
	}
});

it("requests project trust only after an explicit selection and refreshes after approval", async () => {
	useProjectsStore.setState({ addedProjects: ["/trusted"] });
	let approve!: (value: boolean) => void;
	api.ensureProjectTrust.mockImplementationOnce(
		() =>
			new Promise((done) => {
				approve = done;
			}),
	);
	await act(async () => root.render(<ExtensionsPanel />));
	expect(api.ensureProjectTrust).not.toHaveBeenCalled();
	await choose("settings.extensions.card.project", "/trusted");
	expect(api.ensureProjectTrust).toHaveBeenCalledWith({ cwd: "/trusted" });
	const reads = api.getPackageInventory.mock.calls.length;
	await act(async () => approve(true));
	expect(api.getPackageInventory.mock.calls.length).toBeGreaterThan(reads);
	await choose("settings.extensions.card.project", "/trusted");
	expect(api.ensureProjectTrust).toHaveBeenCalledTimes(1);
});

it("keeps user inventory and the project error after trust is refused, and allows an explicit trust check", async () => {
	useProjectsStore.setState({ addedProjects: ["/denied"] });
	api.ensureProjectTrust.mockResolvedValueOnce(false).mockResolvedValueOnce(false);
	api.getPackageInventory.mockResolvedValue({
		packages: [
			{
				id: "demo",
				name: "demo",
				description: "",
				types: [],
				kind: "package",
				status: "installed",
				source: "npm:demo",
				scope: "user",
				declarations: ["npm:demo"],
			},
		],
		project: { path: "/denied", error: "project denied" },
	});
	try {
		await act(async () => root.render(<ExtensionsPanel />));
		await choose("settings.extensions.card.project", "/denied");
		expect(host.textContent).toContain("demo");
		expect(host.textContent).toContain("project denied");
		const check = [...host.querySelectorAll("button")].find(
			(x) => x.textContent === "settings.extensions.card.checkTrust",
		);
		await act(async () => check?.click());
		expect(api.ensureProjectTrust).toHaveBeenCalledTimes(2);
		expect(combobox("settings.extensions.card.project").textContent).toContain("/denied");
	} finally {
		api.getPackageInventory.mockReset();
		api.getPackageInventory.mockResolvedValue({
			packages: [
				{
					id: "demo",
					name: "demo",
					description: "A package",
					types: ["skill"],
					kind: "package",
					status: "installed",
					source: "npm:demo",
					scope: "user",
					installedVersion: "1.0.0",
					declarations: ["npm:demo"],
				},
			],
		});
	}
});

it("ignores an approval that arrives after choosing a different project", async () => {
	useProjectsStore.setState({ addedProjects: ["/a", "/b"] });
	let approve!: (value: boolean) => void;
	api.ensureProjectTrust
		.mockImplementationOnce(
			() =>
				new Promise((done) => {
					approve = done;
				}),
		)
		.mockResolvedValueOnce(false);
	await act(async () => root.render(<ExtensionsPanel />));
	await choose("settings.extensions.card.project", "/a");
	await choose("settings.extensions.card.project", "/b");
	const reads = api.getPackageInventory.mock.calls.length;
	await act(async () => approve(true));
	expect(combobox("settings.extensions.card.project").textContent).toContain("/b");
	expect(api.getPackageInventory.mock.calls.length).toBe(reads);
});

it("hides removed projects from the selector while retaining the selected context", async () => {
	useProjectsStore.setState({ addedProjects: ["/hidden", "/visible", "/removed"] });
	useProjectVisibilityStore.setState({ hiddenProjects: ["/removed"] });
	await act(async () => root.render(<ExtensionsPanel />));
	await act(() => combobox("settings.extensions.card.project").click());
	expect(document.body.querySelector('[role="listbox"]')?.textContent).not.toContain("/removed");
	await act(() => combobox("settings.extensions.card.project").click());
	await choose("settings.extensions.card.project", "/hidden");
	await act(() => useProjectVisibilityStore.setState({ hiddenProjects: ["/hidden", "/removed"] }));
	const trigger = combobox("settings.extensions.card.project");
	expect(trigger.textContent).toContain("/hidden");
	await act(() => trigger.click());
	const menu = document.body.querySelector('[role="listbox"]');
	expect(menu?.textContent).toContain("/visible");
	expect(menu?.querySelector('[role="option"][aria-selected="true"]')?.textContent).toContain("/hidden");
});

it("shows project resource overrides on the reused user installation", async () => {
	api.getPackageInventory.mockResolvedValueOnce({
		packages: [
			{
				id: "demo",
				name: "demo",
				description: "",
				types: ["extension"],
				kind: "package",
				status: "installed",
				source: "npm:demo",
				scope: "user",
				declarations: ["npm:demo"],
				projectOverrides: ['{"source":"npm:demo","extensions":["!broken.js"]}'],
			},
		],
		project: { path: "/work/project" },
	});
	getCatalogStore().setState({ selectedProjectPath: "/work/project" });
	await act(async () => root.render(<ExtensionsPanel />));
	expect(host.querySelectorAll("li")).toHaveLength(1);
	await act(() => host.querySelector("li button")?.dispatchEvent(new MouseEvent("click", { bubbles: true })));
	const dialog = document.body.querySelector('[role="dialog"]');
	expect(dialog?.textContent).toContain("settings.extensions.card.projectOverrides");
	expect(dialog?.textContent).toContain("/work/project");
	expect(dialog?.textContent).toContain('"extensions":["!broken.js"]');
});

it("keeps install failure visible on the card and explains missing npm in details", async () => {
	showCommunity([
		{ ...communityPackage, name: "new-package", description: "New package", types: ["extension"] },
	]);
	getCatalogStore().setState({
		installErrors: { "new-package": `${NPM_NOT_FOUND_SENTINEL}: spawn npm ENOENT` },
	});
	await act(async () => root.render(<ExtensionsPanel />));
	expect(host.querySelector("li")?.textContent).toContain("settings.extensions.card.operationFailed");
	await act(() => (host.querySelector("li button") as HTMLButtonElement).click());
	expect(document.body.querySelector('[role="dialog"] [role="alert"]')?.textContent).toContain(
		"settings.extensions.npmNotFound",
	);
});

it("keeps a failed uninstall visible without hiding the actual installation", async () => {
	await act(async () => root.render(<ExtensionsPanel />));
	const pkg = getCatalogStore().getState().inventory?.packages[0];
	if (!pkg) throw new Error("Missing fixture package");
	await act(() =>
		getCatalogStore().setState({
			packageUpdateStates: {
				[packageUpdateKey(pkg)]: {
					status: "finished",
					result: { status: "updated", from: "0.9.0", to: "1.0.0" },
				},
			},
		}),
	);
	api.removePackage.mockRejectedValueOnce(new Error("Removal failed"));
	await act(async () => getCatalogStore().getState().removeConfiguredPackage(pkg));
	expect(host.querySelector("li")?.textContent).toContain("demo");
	expect(host.querySelector("li")?.textContent).toContain("settings.extensions.card.operationFailed");
});

it("localizes a connection failure instead of exposing a renderer error code", async () => {
	await act(async () => root.render(<ExtensionsPanel />));
	await act(() => getCatalogStore().setState({ inventoryError: PACKAGE_CONNECTION_UNAVAILABLE }));
	expect(host.querySelector('[role="alert"]')?.textContent).toContain(
		"settings.extensions.card.connectionUnavailable",
	);
	expect(host.querySelector('[role="alert"]')?.textContent).not.toContain("PERCHO_PACKAGE_CONNECTION");
});

it("shows installed inventory without a session and opens a dismissible detail dialog", async () => {
	await act(async () => root.render(<ExtensionsPanel />));
	expect(host.textContent).toContain("demo");
	expect(host.textContent).toContain("1.0.0");
	const card = [...host.querySelectorAll("button")].find((button) => button.textContent?.includes("demo"));
	await act(() => card?.focus());
	await act(() => card?.click());
	expect(document.body.querySelector('[role="dialog"]')?.textContent).toContain("npm:demo");
	await act(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
	expect(document.body.querySelector('[role="dialog"]')).toBeNull();
	expect(document.activeElement).toBe(card);
});

it("drops a local detail and pending confirmation when switching environment at the same project selection", async () => {
	const remote = { kind: "ssh", connectionId: "other", environmentId: "other" } as const;
	const show = (environment: React.ContextType<typeof EnvironmentContext>) =>
		act(async () =>
			root.render(
				<EnvironmentContext.Provider value={environment}>
					<ExtensionsPanel />
				</EnvironmentContext.Provider>,
			),
		);
	await show({ kind: "local" });
	const card = [...host.querySelectorAll("button")].find((button) => button.textContent?.includes("demo"));
	if (!card) throw new Error("missing local package");
	await act(() => card.click());
	expect(document.body.querySelector('[role="dialog"]')).not.toBeNull();
	await show(remote);
	expect(document.body.querySelector('[role="dialog"]')).toBeNull();
	expect(api.removePackage).not.toHaveBeenCalled();
});
it("traps focus in the detail dialog and closes it when the project changes", async () => {
	await act(async () => root.render(<ExtensionsPanel />));
	const card = [...host.querySelectorAll("button")].find((button) => button.textContent?.includes("demo"));
	await act(() => card?.click());
	const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]');
	const close = dialog?.querySelector<HTMLButtonElement>(
		'button[aria-label="settings.extensions.card.close"]',
	);
	await act(() => {
		close?.focus();
		document.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true }));
	});
	expect(dialog?.contains(document.activeElement)).toBe(true);
	expect(document.activeElement).not.toBe(close);
	await act(() => getCatalogStore().setState({ selectedProjectPath: "/other-project" }));
	expect(document.body.querySelector('[role="dialog"]')).toBeNull();
	expect(api.removePackage).not.toHaveBeenCalled();
});

it("closes a pending project uninstall when switching projects and never redirects it", async () => {
	await act(async () => root.render(<ExtensionsPanel />));
	const store = getCatalogStore();
	const user = store.getState().inventory?.packages[0];
	if (!user) throw new Error("Missing inventory");
	const project = { ...user, id: "first-project", scope: "project" as const };
	await act(() =>
		store.setState({
			selectedProjectPath: "/first",
			inventory: { packages: [project], project: { path: "/first" } },
		}),
	);
	await act(() => [...host.querySelectorAll("button")].find((x) => x.textContent?.includes("demo"))?.click());
	const dialog = document.body.querySelector('[role="dialog"]');
	await act(() =>
		[...(dialog?.querySelectorAll("button") ?? [])]
			.find((x) => x.textContent === "settings.extensions.uninstall")
			?.click(),
	);
	const confirm = [...(dialog?.querySelectorAll("button") ?? [])].find(
		(x) => x.textContent === "settings.extensions.confirmUninstall",
	);
	expect(confirm).toBeDefined();
	api.getPackageInventory.mockImplementationOnce(() => new Promise(() => {}));
	await act(() => store.getState().setSelectedProjectPath("/second"));
	expect(document.body.querySelector('[role="dialog"]')).toBeNull();
	await act(() => confirm?.click());
	expect(api.removePackage).not.toHaveBeenCalled();
});

it("separates built-in capabilities and explains unavailability without package actions", async () => {
	await act(async () => root.render(<ExtensionsPanel />));
	const tab = [...host.querySelectorAll('[role="tab"]')].find((x) =>
		x.textContent?.includes("tab.builtin"),
	) as HTMLButtonElement;
	await act(async () => tab.click());
	expect(host.textContent).toContain("Built in");
	expect(host.textContent).toContain("settings.extensions.card.builtinAppOwner");
	expect(host.textContent).not.toContain("demo");
	const card = [...host.querySelectorAll("button")].find((x) => x.textContent?.includes("Built in"));
	await act(() => card?.click());
	const dialog = document.body.querySelector('[role="dialog"]');
	expect(dialog?.textContent).toContain("Unsupported");
	expect(dialog?.textContent).toContain("settings.extensions.card.builtinAppOwner");
	expect(dialog?.textContent).not.toContain("uninstall");
});

it("attributes remote built-in capability to the selected runtime package", async () => {
	const environment = { kind: "ssh" as const, connectionId: "owner-server", environmentId: "agent" };
	const release = registerEnvironment(environment);
	useRemoteConnectionStore.setState({
		status: { revision: 1, state: "connected", environment, generation: 1, operations: [] },
	});
	getCatalogStore(environment).setState({ extensionsTab: "builtin" });
	try {
		await act(async () =>
			root.render(
				<EnvironmentContext.Provider value={environment}>
					<ExtensionsPanel />
				</EnvironmentContext.Provider>,
			),
		);
		expect(host.textContent).toContain("settings.extensions.card.builtinRemoteOwner");
		await act(() =>
			[...host.querySelectorAll("button")].find((x) => x.textContent?.includes("Built in"))?.click(),
		);
		expect(document.body.querySelector('[role="dialog"]')?.textContent).toContain(
			"settings.extensions.card.builtinRemoteOwner",
		);
	} finally {
		release();
	}
});

it("keeps two scopes separate and blocks removal when a result is unknown", async () => {
	await act(async () => root.render(<ExtensionsPanel />));
	const store = getCatalogStore();
	const user = store.getState().inventory?.packages[0];
	if (!user) throw new Error("Missing inventory fixture");
	const project = { ...user, id: "project-demo", scope: "project" as const, installedVersion: "2.0.0" };
	await act(() =>
		store.setState({
			selectedProjectPath: "/project",
			inventory: { packages: [user, project] },
			packageUpdateStates: {
				[packageUpdateKey(project)]: {
					status: "unknown",
					error: "disconnected",
					operation: "update",
					targetVersion: "3.0.0",
				},
			},
		}),
	);
	expect(host.textContent).toContain("1.0.0");
	expect(host.textContent).toContain("2.0.0");
	const cards = [...host.querySelectorAll("li")];
	await act(() => cards[1]?.querySelector("button")?.click());
	const dialog = document.body.querySelector('[role="dialog"]');
	expect(dialog?.textContent).toContain("disconnected");
	const uninstall = [...(dialog?.querySelectorAll("button") ?? [])].find((x) =>
		x.textContent?.includes("settings.extensions.uninstall"),
	);
	expect(uninstall?.disabled).toBe(true);
	expect(api.removePackage).not.toHaveBeenCalled();
});

it.each(["update", "remove"] as const)(
	"checks an unknown %s without replaying or permitting uninstall",
	async (operation) => {
		const environment = { kind: "ssh" as const, connectionId: `server-${operation}`, environmentId: "agent" };
		const release = registerEnvironment(environment);
		const receipt = {
			id: "op",
			environment,
			operation: { instanceId: "runtime", epoch: 1, sequence: 1 },
			createdAt: 1,
			receipt: { state: "succeeded" as const },
		};
		useRemoteConnectionStore.setState({
			status: { revision: 1, state: "connected", environment, generation: 1, operations: [receipt] },
		});
		const remote = getCatalogStore(environment);
		remote.setState({ extensionsTab: "loaded" });
		try {
			await act(async () =>
				root.render(
					<EnvironmentContext.Provider value={environment}>
						<ExtensionsPanel />
					</EnvironmentContext.Provider>,
				),
			);
			const user = remote.getState().inventory?.packages[0];
			if (!user) throw new Error("Missing remote inventory");
			await act(() =>
				remote.setState({
					packageUpdateStates: {
						[packageUpdateKey(user)]: {
							status: "unknown",
							error: "lost (op)",
							operation,
							...(operation === "update" ? { targetVersion: "3.0.0" } : {}),
						},
					},
				}),
			);
			await act(() =>
				[...host.querySelectorAll("button")].find((x) => x.textContent?.includes("demo"))?.click(),
			);
			const dialog = document.body.querySelector('[role="dialog"]');
			const uninstall = [...(dialog?.querySelectorAll("button") ?? [])].find(
				(x) => x.textContent === "settings.extensions.uninstall",
			);
			expect(uninstall?.disabled).toBe(true);
			const check = [...(dialog?.querySelectorAll("button") ?? [])].find(
				(x) => x.textContent === "settings.extensions.card.checkResult",
			);
			expect(check).toBeDefined();
			api.getPackageInventory.mockResolvedValueOnce({
				packages: operation === "remove" ? [] : [{ ...user, installedVersion: "3.0.0" }],
			});
			await act(async () => check?.click());
			expect(api.updatePackage).not.toHaveBeenCalled();
			expect(api.removePackage).not.toHaveBeenCalled();
			expect(document.body.querySelector('[role="dialog"]')?.textContent).not.toContain("lost (op)");
		} finally {
			release();
		}
	},
);

it("does not offer writes against an older inventory after a refresh failure", async () => {
	await act(async () => root.render(<ExtensionsPanel />));
	await act(() =>
		getCatalogStore().setState({
			inventoryError: "offline",
			packageUpdates: { demo: { latest: "3.0.0", checkedAt: Date.now() } },
		}),
	);
	const update = [...host.querySelectorAll("button")].find(
		(x) => x.textContent === "settings.extensions.update",
	);
	expect(update?.disabled).toBe(true);
	await act(() => [...host.querySelectorAll("button")].find((x) => x.textContent?.includes("demo"))?.click());
	const dialog = document.body.querySelector('[role="dialog"]');
	const uninstall = [...(dialog?.querySelectorAll("button") ?? [])].find(
		(x) => x.textContent === "settings.extensions.uninstall",
	);
	expect(uninstall?.disabled).toBe(true);
});

it("updates only eligible installations in the filtered list at the displayed version", async () => {
	await act(async () => root.render(<ExtensionsPanel />));
	const store = getCatalogStore();
	const user = store.getState().inventory?.packages[0];
	if (!user) throw new Error("Missing inventory fixture");
	const project = { ...user, id: "project-demo", scope: "project" as const, installedVersion: "2.0.0" };
	await act(() =>
		store.setState({
			selectedProjectPath: "/project",
			inventory: { packages: [user, project] },
			packageUpdates: { demo: { latest: "3.0.0", checkedAt: Date.now() } },
		}),
	);
	await choose("settings.extensions.card.scope", "settings.extensions.scopeUser");
	const batch = [...host.querySelectorAll("button")].find((x) =>
		x.textContent?.includes("settings.extensions.updateList"),
	);
	await act(() => batch?.click());
	expect(api.updatePackage).toHaveBeenCalledWith({
		source: "npm:demo",
		scope: "user",
		targetVersion: "3.0.0",
	});
	expect(api.updatePackage).toHaveBeenCalledTimes(1);
});

it("counts a shared installation only once in the filtered batch", async () => {
	await act(async () => root.render(<ExtensionsPanel />));
	const store = getCatalogStore();
	const user = store.getState().inventory?.packages[0];
	if (!user) throw new Error("Missing fixture");
	await act(() =>
		store.setState({
			inventory: { packages: [user, { ...user }] },
			packageUpdates: { demo: { latest: "3.0.0", checkedAt: Date.now() } },
		}),
	);
	const batch = [...host.querySelectorAll("button")].find((x) =>
		x.textContent?.includes("settings.extensions.updateList"),
	);
	expect(batch?.textContent).toContain(" 1");
	await act(() => batch?.click());
	expect(api.updatePackage).toHaveBeenCalledTimes(1);
});

it("refreshes the same session's runtime diagnostics after a package update", async () => {
	api.getPackageInventory.mockResolvedValueOnce({
		packages: [
			{
				id: "demo",
				name: "demo",
				description: "",
				types: ["extension"],
				kind: "package",
				status: "installed",
				source: "npm:demo",
				scope: "user",
				installedVersion: "1.0.0",
				installedPath: "/agent/demo",
				declarations: ["npm:demo"],
			},
		],
	});
	useSessionsStore.setState({
		activeSessionId: "s1",
		sessions: [{ sessionId: "s1", cwd: "/project", active: true } as never],
	});
	await act(async () => root.render(<ExtensionsPanel />));
	const store = getCatalogStore();
	const pkg = store.getState().inventory?.packages[0];
	if (!pkg) throw new Error("Missing inventory");
	expect(host.textContent).toContain("settings.extensions.card.loadError");
	await act(() => store.setState({ packageUpdates: { demo: { latest: "3.0.0", checkedAt: Date.now() } } }));
	api.getLoadedResources.mockResolvedValueOnce({
		skills: [],
		skillDiagnostics: [],
		extensions: [
			{
				name: "demo entry",
				path: "/agent/demo/index.js",
				scope: "user",
				source: "npm:demo",
				hidden: false,
				toolsCount: 1,
				tools: ["new_tool"],
				commands: [],
				flagsCount: 0,
				shortcutsCount: 0,
			},
		],
		extensionErrors: [],
	});
	api.updatePackage.mockResolvedValueOnce({
		status: "updated",
		from: "1.0.0",
		to: "3.0.0",
		reload: { reloaded: 1, busy: 0, failed: 0 },
	});
	api.getPackageInventory.mockResolvedValueOnce({ packages: [{ ...pkg, installedVersion: "3.0.0" }] });
	const update = [...host.querySelectorAll("button")].find(
		(x) => x.textContent === "settings.extensions.update",
	);
	await act(async () => update?.click());
	await act(() =>
		[...host.querySelectorAll<HTMLButtonElement>("li button")]
			.find((x) => x.textContent?.includes("demo"))
			?.click(),
	);
	const dialog = document.body.querySelector('[role="dialog"]');
	expect(dialog?.textContent).toContain("new_tool");
	expect(dialog?.textContent).not.toContain("broken entry");
	await act(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
	await choose("settings.extensions.card.filter", "settings.extensions.card.attention");
	expect(host.querySelectorAll("li")).toHaveLength(0);
});

it("keeps completed update-filter results visible without resubmitting an unloaded installation", async () => {
	await act(async () => root.render(<ExtensionsPanel />));
	const store = getCatalogStore();
	const user = store.getState().inventory?.packages[0];
	if (!user) throw new Error("Missing fixture");
	await act(() => store.setState({ packageUpdates: { demo: { latest: "3.0.0", checkedAt: Date.now() } } }));
	await choose("settings.extensions.card.filter", "settings.extensions.card.updates");
	api.updatePackage.mockResolvedValueOnce({ status: "updated", from: "1.0.0", to: "3.0.0" });
	api.getPackageInventory.mockResolvedValueOnce({ packages: [{ ...user, installedVersion: "3.0.0" }] });
	const batch = [...host.querySelectorAll("button")].find((x) =>
		x.textContent?.includes("settings.extensions.updateList"),
	);
	await act(async () => batch?.click());
	expect(api.updatePackage).toHaveBeenCalledTimes(1);
	expect(host.textContent).toContain("settings.extensions.card.result.updated");
	expect(host.textContent).toContain("demo");
	expect(batch?.disabled).toBe(true);
	await act(() => batch?.click());
	expect(api.updatePackage).toHaveBeenCalledTimes(1);
});

it("filters the complete installed inventory by name", async () => {
	await act(async () => root.render(<ExtensionsPanel />));
	const input = host.querySelector("input");
	await act(() => {
		if (input) {
			Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, "not present");
			input.dispatchEvent(new Event("input", { bubbles: true }));
		}
	});
	expect(host.textContent).not.toContain("demo");
});
