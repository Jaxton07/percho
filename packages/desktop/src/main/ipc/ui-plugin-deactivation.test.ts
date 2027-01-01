import { IpcChannels, type UiPluginInfo } from "@percho/shared";
import { expect, it, vi } from "vitest";
import type { UiPluginManager } from "../ui-plugins/manager";
import { UiWorkbenchTrust } from "../ui-plugins/workbench-trust";
import { registerUiPluginsIpc } from "./ui-plugins";

const host = vi.hoisted(() => ({
	handlers: {} as Record<string, (args: unknown) => Promise<unknown>>,
	send: vi.fn(),
}));
vi.mock("electron", () => ({}));
vi.mock("./invoke", () => ({
	registerInvokeHandlers: (_: unknown, handlers: typeof host.handlers) =>
		Object.assign(host.handlers, handlers),
}));
vi.mock("./send", () => ({ sendToRenderer: host.send, sendToWindow: vi.fn() }));
vi.mock("../ui-plugins/pet-windows", () => ({ closeDisabledPets: vi.fn() }));

it("notifies the workbench which plugin was disabled only after the config change commits", async () => {
	const info: UiPluginInfo = {
		name: "usage",
		enabled: true,
		trusted: true,
		built: true,
		slots: {},
		contributions: [],
	};
	let finish!: () => void;
	const committed = new Promise<void>((resolve) => {
		finish = resolve;
	});
	const updateConfig = vi.fn().mockRejectedValueOnce(new Error("save failed")).mockReturnValueOnce(committed);
	const manager = { info: () => info, updateConfig } as unknown as UiPluginManager;
	const trust = new UiWorkbenchTrust(
		async () => ({ plugins: {}, assignments: {} }),
		async () => {},
		async () => true,
	);
	registerUiPluginsIpc(manager, trust);
	const setEnabled = host.handlers.uiPluginsSetPluginEnabled;
	if (!setEnabled) throw new Error("Missing set-enabled IPC handler");
	const disable = () => setEnabled({ name: info.name, enabled: false });
	await expect(disable()).rejects.toThrow("save failed");
	const pending = disable();
	await Promise.resolve();
	expect(updateConfig).toHaveBeenCalledTimes(2);
	expect(host.send).not.toHaveBeenCalled();
	finish();
	await pending;
	expect(host.send).toHaveBeenCalledExactlyOnceWith(IpcChannels.UiPluginsEvent, {
		kind: "config",
		deactivated: info.name,
	});
});
