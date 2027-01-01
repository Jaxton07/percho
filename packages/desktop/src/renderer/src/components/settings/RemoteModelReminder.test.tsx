// @vitest-environment happy-dom

import type { EnvironmentRef } from "@percho/shared";
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({
	list: vi.fn<() => Promise<import("@percho/shared").ProviderInfo[]>>(async () => []),
	diagnostic: vi.fn<() => Promise<string | null>>(async () => null),
	save: vi.fn(async () => {}),
	remove: vi.fn(async () => {}),
	calls: [] as string[],
}));
vi.mock("../../environment-api", () => ({
	getExecutionApi: (env: EnvironmentRef) => {
		fixture.calls.push(env.kind);
		return {
			listProviders: fixture.list,
			getModelDiagnostics: fixture.diagnostic,
			getModelPrefs: async () => ({ hiddenModels: {}, subagentModels: {} }),
			listSubagents: async () => [],
			listModels: async () => [],
			getPermissionConfig: async () => ({ enabled: true }),
			setProviderBaseUrl: fixture.save,
			removeCredential: fixture.remove,
		};
	},
}));
vi.mock("../../i18n", () => ({
	useT: () => (key: string) => key,
	translate: (_: string, key: string) => key,
}));
vi.mock("../../lib/use-edge-fade", () => ({ useEdgeFade: () => {} }));
vi.mock("./GeneralPanel", () => ({ GeneralPanel: () => null }));
vi.mock("./AppearancePanel", () => ({ AppearancePanel: () => null }));
vi.mock("./ArchivedChatsPanel", () => ({ ArchivedChatsPanel: () => null }));
vi.mock("./extensions/ExtensionsPanel", () => ({ ExtensionsPanel: () => null }));
vi.mock("./LanObserverPanel", () => ({ LanObserverPanel: () => null }));
vi.mock("./mcp/McpPanel", () => ({ McpPanel: () => null }));
vi.mock("./SkillsPanel", () => ({ SkillsPanel: () => null }));
vi.mock("./AboutPanel", () => ({ AboutPanel: () => null }));

import { useRemoteConnectionStore } from "../../stores/remote-connection";
import { getSettingsStore, useLocalSettingsStore } from "../../stores/settings";
import { SettingsDialog } from "./SettingsDialog";

vi.stubGlobal("React", React);
vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
beforeEach(() => {
	fixture.calls.length = 0;
	fixture.list.mockReset().mockResolvedValue([]);
	fixture.diagnostic.mockReset().mockResolvedValue(null);
	fixture.save.mockReset().mockResolvedValue();
	fixture.remove.mockReset().mockResolvedValue();
});
it("reads the connected remote locally and opens its provider settings without reading local models", async () => {
	const environment = { kind: "ssh" as const, connectionId: "test-server", environmentId: "test-env" };
	useRemoteConnectionStore.setState({
		status: {
			epoch: "test",
			generation: 1,
			revision: 1,
			state: "connected",
			connectionId: environment.connectionId,
			environment,
		},
		catalog: {
			epoch: "test",
			revision: 1,
			records: [
				{
					connectionId: environment.connectionId,
					alias: "Test host",
					revision: 1,
					binding: { environmentId: environment.environmentId, uid: 1, canonicalAgentDir: "/fixture" },
				},
			],
			lastSuccessfulConnectionId: null,
		},
	});
	useLocalSettingsStore.setState({ open: true, category: "remote" });
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	await act(async () => {
		root.render(<SettingsDialog />);
	});
	const link = host.querySelector<HTMLButtonElement>('[aria-label="remote.ux.modelSetupReminder"]');
	expect(link).not.toBeNull();
	expect(fixture.list).toHaveBeenCalledWith({});
	expect(fixture.calls).not.toContain("local");
	await act(async () => link?.click());
	expect(host.textContent).toContain("Test host");
	expect(host.textContent).toContain("settings.models.providers");
	expect(fixture.calls).not.toContain("local");
	await act(async () => root.unmount());
	host.remove();
});

it("rechecks configuration when returning from models", async () => {
	const environment = { kind: "ssh" as const, connectionId: "return-server", environmentId: "env" };
	useRemoteConnectionStore.setState({
		status: {
			epoch: "test",
			generation: 1,
			revision: 1,
			state: "connected",
			connectionId: environment.connectionId,
			environment,
		},
		catalog: {
			epoch: "test",
			revision: 1,
			records: [
				{
					connectionId: environment.connectionId,
					alias: "Host",
					revision: 1,
					binding: { environmentId: "env", uid: 1, canonicalAgentDir: "/fixture" },
				},
			],
			lastSuccessfulConnectionId: null,
		},
	});
	useLocalSettingsStore.setState({ open: true, category: "remote" });
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	await act(async () => {
		root.render(<SettingsDialog />);
	});
	const link = host.querySelector<HTMLButtonElement>('[aria-label="remote.ux.modelSetupReminder"]');
	expect(link).not.toBeNull();
	await act(async () => link?.click());
	fixture.list.mockResolvedValue([
		{ id: "p", name: "P", custom: false, configured: true, models: [{ id: "m", name: "M" }] },
	]);
	const remote = [...document.querySelectorAll("button")].find((button) =>
		button.textContent?.includes("settings.category.remote"),
	);
	await act(async () => remote?.click());
	expect(host.querySelector('[aria-label="remote.ux.modelSetupReminder"]')).toBeNull();
	await act(async () => root.unmount());
	host.remove();
});

it.each(["diagnostic", "failure", "configured", "configured-hidden"])(
	"does not misreport %s",
	async (scenario) => {
		const environment = { kind: "ssh" as const, connectionId: `server-${scenario}`, environmentId: "env" };
		if (scenario === "diagnostic") fixture.diagnostic.mockResolvedValue("invalid configuration");
		if (scenario === "failure") fixture.list.mockRejectedValue(new Error("offline"));
		if (scenario.startsWith("configured"))
			fixture.list.mockResolvedValue([
				{
					id: "provider",
					name: "Provider",
					custom: false,
					configured: true,
					models: [{ id: "hidden-model", name: "Model" }],
				},
			]);
		if (scenario === "configured-hidden")
			getSettingsStore(environment).setState({
				modelPrefs: { hiddenModels: { provider: ["hidden-model"] }, subagentModels: {} },
			});
		useRemoteConnectionStore.setState({
			status: {
				epoch: "test",
				generation: 1,
				revision: 1,
				state: "connected",
				connectionId: environment.connectionId,
				environment,
			},
			catalog: {
				epoch: "test",
				revision: 1,
				records: [
					{
						connectionId: environment.connectionId,
						alias: "Host",
						revision: 1,
						binding: { environmentId: "env", uid: 1, canonicalAgentDir: "/fixture" },
					},
				],
				lastSuccessfulConnectionId: null,
			},
		});
		useLocalSettingsStore.setState({ open: true, category: "remote" });
		const host = document.createElement("div");
		document.body.append(host);
		const root = createRoot(host);
		await act(async () => {
			root.render(<SettingsDialog />);
		});
		expect(host.querySelector('[aria-label="remote.ux.modelSetupReminder"]')).toBeNull();
		await act(async () => root.unmount());
		host.remove();
	},
);

it("supersedes a pending SSH-page read when a provider save finishes, and restores the reminder after removal", async () => {
	const environment = { kind: "ssh" as const, connectionId: "save-server", environmentId: "env" };
	const provider = (configured: boolean) => ({
		id: "p",
		name: "Provider",
		custom: false,
		configured,
		authSource: configured ? "stored" : undefined,
		models: [{ id: "m", name: "Model" }],
	});
	let configured = false;
	let deferNext = false;
	let finishOld!: (providers: import("@percho/shared").ProviderInfo[]) => void;
	let finishSave!: () => void;
	fixture.list.mockImplementation(() => {
		if (!deferNext) return Promise.resolve([provider(configured)]);
		deferNext = false;
		return new Promise((resolve) => {
			finishOld = resolve;
		});
	});
	fixture.save.mockImplementation(
		() =>
			new Promise<void>((resolve) => {
				finishSave = () => {
					configured = true;
					resolve();
				};
			}),
	);
	fixture.remove.mockImplementation(async () => {
		configured = false;
	});
	useRemoteConnectionStore.setState({
		status: {
			epoch: "test",
			generation: 1,
			revision: 1,
			state: "connected",
			connectionId: environment.connectionId,
			environment,
		},
		catalog: {
			epoch: "test",
			revision: 1,
			records: [
				{
					connectionId: environment.connectionId,
					alias: "Host",
					revision: 1,
					binding: { environmentId: "env", uid: 1, canonicalAgentDir: "/fixture" },
				},
			],
			lastSuccessfulConnectionId: null,
		},
	});
	useLocalSettingsStore.setState({ open: true, category: "remote" });
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	await act(async () => {
		root.render(<SettingsDialog />);
	});
	const button = (label: string) =>
		[...document.querySelectorAll("button")].find(
			(element) =>
				element.getAttribute("aria-label") === label ||
				element.textContent === label ||
				(label === "settings.category.remote" && element.textContent?.startsWith(label)),
		);
	await act(async () => button("remote.ux.modelSetupReminder")?.click());
	await act(async () => button("settings.providers.builtinEdit")?.click());
	expect(button("common.save")).toBeDefined();
	await act(async () => button("common.save")?.click());
	expect(fixture.save).toHaveBeenCalled();
	deferNext = true;
	await act(async () => button("settings.category.remote")?.click());
	expect(finishOld).toBeDefined();
	expect(button("remote.ux.modelSetupReminder")).toBeUndefined();
	const readsBeforeSave = fixture.list.mock.calls.length;
	await act(async () => finishSave());
	expect(fixture.list.mock.calls.length).toBe(readsBeforeSave + 1);
	await act(async () => finishOld([provider(false)]));
	expect(button("remote.ux.modelSetupReminder")).toBeUndefined();
	await act(async () => button("settings.category.models")?.click());
	expect(button("settings.providers.removeCredential")).toBeDefined();
	await act(async () => button("settings.providers.removeCredential")?.click());
	expect(fixture.remove).toHaveBeenCalled();
	await act(async () => button("settings.category.remote")?.click());
	expect(button("remote.ux.modelSetupReminder")).toBeDefined();
	expect(fixture.calls).not.toContain("local");
	await act(async () => root.unmount());
	host.remove();
});

it("does not redirect a click made after disconnection to the local model page", async () => {
	const environment = { kind: "ssh" as const, connectionId: "disconnect-before", environmentId: "env" };
	useRemoteConnectionStore.setState({
		status: {
			epoch: "test",
			generation: 1,
			revision: 1,
			state: "connected",
			connectionId: environment.connectionId,
			environment,
		},
		catalog: {
			epoch: "test",
			revision: 1,
			records: [
				{
					connectionId: environment.connectionId,
					alias: "Host",
					revision: 1,
					binding: { environmentId: "env", uid: 1, canonicalAgentDir: "/fixture" },
				},
			],
			lastSuccessfulConnectionId: null,
		},
	});
	useLocalSettingsStore.setState({ open: true, category: "remote" });
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	await act(async () => {
		root.render(<SettingsDialog />);
	});
	const link = host.querySelector<HTMLButtonElement>('[aria-label="remote.ux.modelSetupReminder"]');
	expect(link).not.toBeNull();
	await act(async () => {
		useRemoteConnectionStore.setState({
			status: { epoch: "test", generation: 2, revision: 2, state: "disconnected" },
		});
		link?.click();
	});
	expect(useLocalSettingsStore.getState().category).toBe("remote");
	expect(host.textContent).toContain("notifications.targetUnavailable");
	expect(fixture.calls).not.toContain("local");
	await act(async () => root.unmount());
	host.remove();
});

it("keeps the remote target when disconnected after entering providers", async () => {
	const environment = { kind: "ssh" as const, connectionId: "disconnect-after", environmentId: "env" };
	fixture.list.mockResolvedValue([
		{ id: "p", name: "Provider", custom: false, configured: false, models: [{ id: "m", name: "Model" }] },
	]);
	fixture.save.mockRejectedValue(new Error("offline"));
	useRemoteConnectionStore.setState({
		status: {
			epoch: "test",
			generation: 1,
			revision: 1,
			state: "connected",
			connectionId: environment.connectionId,
			environment,
		},
		catalog: {
			epoch: "test",
			revision: 1,
			records: [
				{
					connectionId: environment.connectionId,
					alias: "Host",
					revision: 1,
					binding: { environmentId: "env", uid: 1, canonicalAgentDir: "/fixture" },
				},
			],
			lastSuccessfulConnectionId: null,
		},
	});
	useLocalSettingsStore.setState({ open: true, category: "remote" });
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	await act(async () => {
		root.render(<SettingsDialog />);
	});
	const button = (label: string) =>
		[...document.querySelectorAll("button")].find(
			(element) => element.getAttribute("aria-label") === label || element.textContent === label,
		);
	await act(async () => button("remote.ux.modelSetupReminder")?.click());
	await act(async () => {
		useRemoteConnectionStore.setState({
			status: { epoch: "test", generation: 2, revision: 2, state: "disconnected" },
		});
	});
	expect(host.textContent).toContain("Host");
	await act(async () => button("settings.providers.builtinEdit")?.click());
	await act(async () => button("common.save")?.click());
	expect(fixture.save).toHaveBeenCalled();
	expect(fixture.calls).not.toContain("local");
	expect(host.textContent).toContain("offline");
	await act(async () => root.unmount());
	host.remove();
});

it("does not publish old local or network reads after disconnect while the model page stays open", async () => {
	const environment = { kind: "ssh" as const, connectionId: "catalog-reconnect", environmentId: "env" };
	const status = {
		epoch: "test",
		generation: 1,
		revision: 1,
		state: "connected" as const,
		connectionId: environment.connectionId,
		environment,
	};
	useRemoteConnectionStore.setState({
		status,
		catalog: {
			epoch: "test",
			revision: 1,
			lastSuccessfulConnectionId: null,
			records: [
				{
					connectionId: environment.connectionId,
					alias: "Host",
					revision: 1,
					binding: { environmentId: "env", uid: 1, canonicalAgentDir: "/fixture" },
				},
			],
		},
	});
	useLocalSettingsStore.setState({ open: true, category: "remote" });
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	await act(async () => root.render(<SettingsDialog />));
	await act(async () =>
		host.querySelector<HTMLButtonElement>('[aria-label="remote.ux.modelSetupReminder"]')?.click(),
	);
	expect(host.textContent).toContain("settings.models.providers");
	const store = getSettingsStore(environment);
	let localResolve!: (value: import("@percho/shared").ProviderInfo[]) => void;
	let networkResolve!: (value: import("@percho/shared").ProviderInfo[]) => void;
	fixture.list
		.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					localResolve = resolve;
				}),
		)
		.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					networkResolve = resolve;
				}),
		)
		.mockRejectedValue(new Error("new connection failed"));
	let local!: ReturnType<ReturnType<typeof store.getState>["checkModelCatalog"]>;
	let network!: Promise<void>;
	await act(async () => {
		local = store.getState().checkModelCatalog();
		network = store.getState().refreshProvidersFromNetwork();
	});
	await act(async () => {
		useRemoteConnectionStore
			.getState()
			.accept({ epoch: "test", generation: 2, revision: 2, state: "disconnected" });
		useRemoteConnectionStore.setState({ status: { ...status, generation: 3, revision: 3 } });
	});
	await act(async () => {
		await store.getState().checkModelCatalog();
		await store.getState().refreshProvidersFromNetwork();
	});
	const stale = [{ id: "stale", name: "Stale Provider", custom: false, configured: true, models: [] }];
	await act(async () => {
		localResolve(stale);
		networkResolve(stale);
		await Promise.all([local, network]);
	});
	expect(store.getState().providers).toEqual([]);
	expect(store.getState().error).toContain("new connection failed");
	expect(store.getState().loading).toBe(false);
	expect(store.getState().refreshing).toBe(false);
	expect(host.textContent).not.toContain("Stale Provider");
	await act(async () => root.unmount());
	host.remove();
});

it("rechecks the reminder when the remote service instance changes", async () => {
	const environment = { kind: "ssh" as const, connectionId: "restarted", environmentId: "env" };
	const status = {
		epoch: "test",
		generation: 1,
		revision: 1,
		state: "connected" as const,
		connectionId: environment.connectionId,
		environment,
		instanceId: "first",
	};
	useRemoteConnectionStore.setState({
		status,
		catalog: {
			epoch: "test",
			revision: 1,
			lastSuccessfulConnectionId: null,
			records: [
				{
					connectionId: environment.connectionId,
					alias: "Host",
					revision: 1,
					binding: { environmentId: "env", uid: 1, canonicalAgentDir: "/fixture" },
				},
			],
		},
	});
	useLocalSettingsStore.setState({ open: true, category: "remote" });
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const reminder = () => host.querySelector('[aria-label="remote.ux.modelSetupReminder"]');
	await act(async () => root.render(<SettingsDialog />));
	expect(reminder()).not.toBeNull();
	fixture.list.mockResolvedValue([
		{ id: "p", name: "P", custom: false, configured: true, models: [{ id: "m", name: "M" }] },
	]);
	await act(async () => useRemoteConnectionStore.setState({ status: { ...status, instanceId: "second" } }));
	expect(reminder()).toBeNull();
	await act(async () => root.unmount());
	host.remove();
});

it("ignores a late result from a previous connection generation", async () => {
	const environment = { kind: "ssh" as const, connectionId: "stale-server", environmentId: "env" };
	let finish!: (value: import("@percho/shared").ProviderInfo[]) => void;
	fixture.list
		.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					finish = resolve;
				}),
		)
		.mockResolvedValue([
			{ id: "p", name: "P", custom: false, configured: true, models: [{ id: "m", name: "M" }] },
		]);
	useRemoteConnectionStore.setState({
		status: {
			epoch: "test",
			generation: 1,
			revision: 1,
			state: "connected",
			connectionId: environment.connectionId,
			environment,
		},
		catalog: {
			epoch: "test",
			revision: 1,
			records: [
				{
					connectionId: environment.connectionId,
					alias: "Host",
					revision: 1,
					binding: { environmentId: "env", uid: 1, canonicalAgentDir: "/fixture" },
				},
			],
			lastSuccessfulConnectionId: null,
		},
	});
	useLocalSettingsStore.setState({ open: true, category: "remote" });
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	await act(async () => {
		root.render(<SettingsDialog />);
	});
	await act(async () => {
		useRemoteConnectionStore
			.getState()
			.accept({ epoch: "test", generation: 2, revision: 2, state: "disconnected" });
		useRemoteConnectionStore.setState({
			status: {
				epoch: "test",
				generation: 3,
				revision: 3,
				state: "connected",
				connectionId: environment.connectionId,
				environment,
			},
		});
	});
	await act(async () => {
		finish([]);
	});
	expect(host.querySelector('[aria-label="remote.ux.modelSetupReminder"]')).toBeNull();
	await act(async () => root.unmount());
	host.remove();
});
