import { IpcChannels, KNOWN_UI_SLOTS, UI_PLUGINS_CHANNELS, UI_REGIONS } from "@percho/shared";
import { shell } from "electron";
import { loadUiPluginsConfig } from "../ui-plugins/config";
import type { UiPluginManager } from "../ui-plugins/manager";
import { closeDisabledPets, desktopPetsUnsupported, petCommand } from "../ui-plugins/pet-windows";
import type { UiWorkbenchTrust } from "../ui-plugins/workbench-trust";
import { getWorkbenchWindow, isWorkbenchMainFrame } from "../workbench-window";
import { registerInvokeHandlers } from "./invoke";
import { sendToRenderer } from "./send";

/** 配置类变更（总开关/启用/指派）→ 通知 renderer 全量对齐 */
function pushConfigEvent(): void {
	closeDisabledPets();
	sendToRenderer(IpcChannels.UiPluginsEvent, { kind: "config" });
}

/**
 * UI 插件域：配置读写 / 列表 / 构建 / 代码读取 / 目录打开。
 * 安全细则（spec §9）：readCode/openDir 只接受 manager 白名单内的合法插件名（禁路径）；
 * 所有参数做类型检查，非法直接 return。
 */
export function registerUiPluginsIpc(
	manager: UiPluginManager,
	trust: Pick<UiWorkbenchTrust, "configurePlugin" | "serve">,
): void {
	registerInvokeHandlers(UI_PLUGINS_CHANNELS, {
		uiPluginsGetConfig: () => loadUiPluginsConfig(),
		// 启用=信任：enabled=true 时 trusted 一并落盘；await 落盘后才返回（renderer invoke 读到的是写入后的最新配置）
		uiPluginsSetEnabled: async ({ enabled }) => {
			if (typeof enabled !== "boolean") return;
			await manager.updateConfig({ kind: "set-enabled", enabled });
			pushConfigEvent();
		},
		uiPluginsList: () =>
			desktopPetsUnsupported()
				? manager
						.list()
						.map((plugin) =>
							plugin.contributions.some((c) => c.region === UI_REGIONS.DesktopPet)
								? { ...plugin, desktopPetUnsupported: true }
								: plugin,
						)
				: manager.list(),
		uiPluginsPet: (command, event) => {
			const owner = getWorkbenchWindow();
			if (!owner || !isWorkbenchMainFrame(event)) return Promise.resolve(null);
			return petCommand(owner, manager, command);
		},
		// readCode/openDir 只接受 manager 白名单内的合法插件名（禁路径，spec §9）
		uiPluginsReadCode: async ({ name }) => {
			if (typeof name !== "string" || name.length === 0) return { error: "参数非法" };
			try {
				return await trust.serve(name, () => manager.readCode(name));
			} catch (error) {
				return { error: error instanceof Error ? error.message : "Plugin trust check failed" };
			}
		},
		uiPluginsSetPluginEnabled: async ({ name, enabled }) => {
			if (typeof name !== "string" || typeof enabled !== "boolean") return;
			const info = manager.info(name);
			if (!info || info.invalidReason) return;
			const changed = await trust.configurePlugin(name, enabled, () =>
				manager.updateConfig({ kind: "set-plugin-enabled", name, enabled }),
			);
			if (!changed) return;
			pushConfigEvent();
		},
		uiPluginsAssignSlot: async ({ slot, pluginName }) => {
			if (typeof slot !== "string" || !KNOWN_UI_SLOTS.includes(slot)) return;
			if (pluginName !== null && typeof pluginName !== "string") return;
			await manager.updateConfig({ kind: "assign-slot", slot, pluginName });
			pushConfigEvent();
		},
		uiPluginsRebuild: async ({ name }) => {
			if (typeof name !== "string" || name.length === 0) return { ok: false as const, error: "参数非法" };
			const ok = await manager.ensureBuilt(name, true);
			if (!ok) {
				const info = manager.info(name);
				return { ok: false as const, error: info?.buildError ?? "构建失败" };
			}
			// 重建成功 → 通知 renderer 重载该插件（旧代码立即替换）
			sendToRenderer(IpcChannels.UiPluginsEvent, { kind: "changed", name });
			return { ok: true as const };
		},
		uiPluginsOpenDir: ({ name }) => {
			if (name !== undefined && name !== null && typeof name !== "string") return;
			const dir = typeof name === "string" ? manager.pluginDirOf(name) : manager.rootDir();
			if (!dir) return;
			void shell.openPath(dir);
		},
		uiPluginsReadState: async (args) => {
			const name = pluginStateTarget(args);
			if (!name || !manager.canUseState(name)) return {};
			return manager.pluginState.read(name);
		},
		uiPluginsWriteState: async (args) => {
			const name = pluginStateTarget(args);
			if (!name) return { ok: false as const, error: "Invalid plugin state request" };
			if (!manager.canUseState(name)) return { ok: false as const, error: "Plugin is not enabled" };
			try {
				await manager.pluginState.apply(name, args.changes);
				return { ok: true as const };
			} catch (error) {
				return { ok: false as const, error: error instanceof Error ? error.message : String(error) };
			}
		},
	});
}

function pluginStateTarget(args: unknown): string | undefined {
	if (!args || typeof args !== "object" || Array.isArray(args)) return undefined;
	const { name } = args as { name?: unknown };
	return typeof name === "string" ? name : undefined;
}
