import type { UiPluginInfo, UiPluginsEventPayload } from "@percho/shared";
import { expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
	uiPluginsGetConfig: vi.fn(async () => ({ plugins: {}, assignments: {} })),
	uiPluginsList: vi.fn<() => Promise<UiPluginInfo[]>>(),
	uiPluginsReadCode: vi.fn(async (_args: { name: string }) => ({ error: "fixture" })),
	onUiPluginsEvent: vi.fn<(_callback: (event: UiPluginsEventPayload) => void) => void>(),
}));
vi.mock("../api", () => ({ getPi: () => api }));

import { initUiPlugins } from "./loader";
import { useUiPluginRegistry } from "./registry";

it("without a master switch, startup and reload read code only for enabled, trusted plugins", async () => {
	const active: UiPluginInfo = {
		name: "active",
		enabled: true,
		trusted: true,
		built: true,
		slots: {},
		contributions: [],
	};
	const disabled = { ...active, name: "disabled", enabled: false };
	const untrusted = { ...active, name: "untrusted", trusted: false };
	const invalid = { ...active, name: "invalid", invalidReason: "bad manifest" };
	api.uiPluginsList.mockResolvedValue([active, disabled, untrusted, invalid]);
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	try {
		await initUiPlugins();
		expect(api.uiPluginsReadCode.mock.calls).toEqual([[{ name: active.name }]]);
		const notify = api.onUiPluginsEvent.mock.calls[0]?.[0];
		expect(notify).toBeTypeOf("function");
		if (!notify) throw new Error("Missing plugin event subscription");
		api.uiPluginsList.mockResolvedValue([
			{ ...active, enabled: false },
			{ ...disabled, enabled: true },
		]);
		notify({ kind: "changed", name: active.name });
		notify({ kind: "config" });
		await vi.waitFor(() =>
			expect(api.uiPluginsReadCode.mock.calls).toEqual([[{ name: active.name }], [{ name: disabled.name }]]),
		);
	} finally {
		warn.mockRestore();
	}
});

it("启用其他插件时保留已挂载的内置桌宠，停用时正常移除", async () => {
	const pet = {
		name: "eva-asuka",
		builtin: true,
		enabled: true,
		trusted: true,
		built: true,
		perchoUi: 1,
		main: "src/index.tsx",
		slots: {},
		contributions: [{ id: "pet", region: "desktop.pet", export: "Pet" }],
	};
	const registry = useUiPluginRegistry.getState();
	registry.applyPlugin(pet, { Pet: () => null }, []);
	const current = () =>
		useUiPluginRegistry.getState().contributions["desktop.pet"]?.find((c) => c.pluginName === pet.name);
	const before = current();
	expect(before).toBeDefined();
	api.uiPluginsReadCode.mockClear();
	api.uiPluginsList.mockResolvedValue([pet, { ...pet, name: "other" }]);
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	try {
		await initUiPlugins();
		expect(api.uiPluginsReadCode.mock.calls).toEqual([[{ name: "other" }]]);
		expect(current()).toBe(before);
		api.uiPluginsList.mockResolvedValue([{ ...pet, enabled: false }]);
		await initUiPlugins();
		expect(current()).toBeUndefined();
	} finally {
		registry.removePlugin(pet.name);
		warn.mockRestore();
	}
});

it("removes a confirmed-disabled plugin immediately and ignores an older eligible plugin list", async () => {
	const overlay = {
		name: "usage",
		enabled: true,
		trusted: true,
		built: true,
		perchoUi: 1,
		main: "src/index.tsx",
		slots: {},
		contributions: [{ id: "meter", region: "app.overlay", export: "Meter" }],
	};
	const registry = useUiPluginRegistry.getState();
	registry.applyPlugin(overlay, { Meter: () => null }, []);
	api.uiPluginsReadCode.mockClear();
	let resolveList!: (plugins: UiPluginInfo[]) => void;
	const oldList = new Promise<UiPluginInfo[]>((resolve) => {
		resolveList = resolve;
	});
	api.uiPluginsList.mockReturnValueOnce(oldList).mockResolvedValue([{ ...overlay, enabled: false }]);
	const loading = initUiPlugins();
	const notify = api.onUiPluginsEvent.mock.calls[0]?.[0];
	if (!notify) throw new Error("Missing plugin event subscription");
	await Promise.resolve();
	notify({ kind: "config", deactivated: overlay.name });
	expect(useUiPluginRegistry.getState().contributions["app.overlay"]).toBeUndefined();
	resolveList([overlay]);
	await loading;
	await initUiPlugins();
	expect(api.uiPluginsReadCode).not.toHaveBeenCalled();
});
