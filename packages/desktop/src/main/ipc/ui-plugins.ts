import {
	IpcChannels,
	KNOWN_UI_SLOTS,
	UI_PLUGINS_CHANNELS,
	UI_REGIONS,
	type UiPluginFeedSnapshot,
} from "@percho/shared";
import { app, type BrowserWindow, dialog, type IpcMainInvokeEvent, shell } from "electron";
import { loadUiPluginsConfig } from "../ui-plugins/config";
import type { UiPluginManager } from "../ui-plugins/manager";
import { closeDisabledPets, desktopPetsUnsupported, petCommand } from "../ui-plugins/pet-windows";
import type { UiWorkbenchTrust } from "../ui-plugins/workbench-trust";
import { getWorkbenchWindow, isWorkbenchMainFrame } from "../workbench-window";
import { registerInvokeHandlers } from "./invoke";
import { sendToRenderer, sendToWindow } from "./send";

const { uiPluginsRegister, uiPluginsRemove, ...pluginChannels } = UI_PLUGINS_CHANNELS;
const feedSubscriptionId = /^[A-Za-z0-9-]{1,64}$/;
const MAX_FEED_SUBSCRIPTIONS = 256;

function requireWorkbench(event?: IpcMainInvokeEvent) {
	const owner = getWorkbenchWindow();
	if (!owner || !isWorkbenchMainFrame(event)) throw new Error("只能在桌面工作台中管理 UI 插件");
	return owner;
}

export function registerUiPluginManagementIpc(
	manager: UiPluginManager,
	trust: Pick<UiWorkbenchTrust, "managePlugin">,
): void {
	registerInvokeHandlers(
		{ uiPluginsRegister, uiPluginsRemove },
		{
			uiPluginsRegister: async (_, event) => {
				const owner = requireWorkbench(event);
				const zh = app.getLocale().startsWith("zh");
				const result = await dialog.showOpenDialog(owner, {
					title: zh ? "选择 UI 插件目录" : "Select a UI plugin folder",
					properties: ["openDirectory", "noResolveAliases"],
				});
				const source = result.filePaths[0];
				if (result.canceled || !source) return null;
				return trust.managePlugin(async (forget) => {
					const name = await manager.registerLocal(source, () => requireWorkbench(event));
					forget(name);
					pushConfigEvent();
					return name;
				});
			},
			uiPluginsRemove: async (args, event) => {
				const owner = requireWorkbench(event);
				const name = args?.name;
				if (typeof name !== "string") throw new Error("插件名称非法");
				const zh = app.getLocale().startsWith("zh");
				return trust.managePlugin((forget) =>
					manager.removeLocal(
						name,
						async (path) => {
							requireWorkbench(event);
							const result = await dialog.showMessageBox(owner, {
								type: "warning",
								message: zh ? `删除 UI 插件「${name}」？` : `Remove the UI plugin “${name}”?`,
								detail: zh
									? `将插件目录（含源码）移到废纸篓。通过注册导入时，外部源目录不受影响。\n\n${path}`
									: `The plugin folder, including its source files, will be moved to the trash. If it was imported, the external source folder is not affected.\n\n${path}`,
								buttons: zh ? ["取消", "移到废纸篓"] : ["Cancel", "Move to Trash"],
								defaultId: 0,
								cancelId: 0,
								noLink: true,
							});
							return result.response === 1;
						},
						(path) => {
							requireWorkbench(event);
							return shell.trashItem(path);
						},
						() => {
							forget(name);
							pushConfigEvent(name);
						},
					),
				);
			},
		},
	);
}

/** 配置类变更（启用/指派）→ 通知 renderer 全量对齐 */
function pushConfigEvent(deactivated?: string): void {
	closeDisabledPets();
	sendToRenderer(
		IpcChannels.UiPluginsEvent,
		deactivated ? { kind: "config", deactivated } : { kind: "config" },
	);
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
	const feedSubscriptions = new Map<string, { cancel: () => void }>();
	let feedOwner: BrowserWindow | undefined;
	let detachFeedOwner: (() => void) | undefined;
	const cancelFeed = (id: string) => {
		const subscription = feedSubscriptions.get(id);
		feedSubscriptions.delete(id);
		subscription?.cancel();
	};
	const clearFeeds = () => {
		for (const id of feedSubscriptions.keys()) cancelFeed(id);
	};
	const bindFeedOwner = (owner: BrowserWindow) => {
		if (feedOwner === owner) return;
		detachFeedOwner?.();
		feedOwner = owner;
		const contents = owner.webContents;
		const navigation = (_event: Electron.Event, _url: string, inPlace: boolean, mainFrame: boolean) => {
			if (mainFrame && !inPlace) clearFeeds();
		};
		const detach = () => {
			clearFeeds();
			feedOwner = undefined;
			detachFeedOwner = undefined;
			owner.off("closed", detach);
			contents.off("did-start-navigation", navigation);
			contents.off("render-process-gone", clearFeeds);
		};
		detachFeedOwner = detach;
		owner.once("closed", detach);
		contents.on("did-start-navigation", navigation);
		contents.on("render-process-gone", clearFeeds);
	};

	registerInvokeHandlers(pluginChannels, {
		uiPluginsGetConfig: () => loadUiPluginsConfig(),
		uiPluginsList: () =>
			manager
				.list()
				.map((plugin) =>
					plugin.contributions.some((c) => c.region === UI_REGIONS.DesktopPet) && desktopPetsUnsupported()
						? { ...plugin, desktopPetUnsupported: true }
						: plugin,
				),
		uiPluginsPet: (command, event) => {
			const owner = getWorkbenchWindow();
			if (!owner || !isWorkbenchMainFrame(event)) return Promise.resolve(null);
			return petCommand(owner, manager, command);
		},
		// readCode/openDir 只接受 manager 白名单内的合法插件名（禁路径，spec §9）
		uiPluginsReadCode: async ({ name }) => {
			if (typeof name !== "string" || name.length === 0) return { error: "参数非法" };
			if (manager.safeMode) return { error: "UI plugins are disabled in safe mode" };
			if (!manager.canUseState(name)) return { error: "Plugin is not enabled" };
			try {
				return await trust.serve(
					name,
					() => manager.readCode(name),
					() => manager.canUseState(name),
				);
			} catch (error) {
				return { error: error instanceof Error ? error.message : "Plugin trust check failed" };
			}
		},
		// 启用=信任；await 落盘后才返回和推送配置事件。
		uiPluginsSetPluginEnabled: async ({ name, enabled }) => {
			if (typeof name !== "string" || typeof enabled !== "boolean") return;
			const info = manager.info(name);
			if (!info || (enabled && info.invalidReason)) return;
			const changed = await trust.configurePlugin(
				name,
				enabled,
				() => manager.updateConfig({ kind: "set-plugin-enabled", name, enabled }),
				() => {
					const current = manager.info(name);
					return Boolean(current && (!enabled || !current.invalidReason));
				},
			);
			if (!changed) return;
			pushConfigEvent(enabled ? undefined : name);
		},
		uiPluginsAssignSlot: async ({ slot, pluginName }) => {
			if (typeof slot !== "string" || !KNOWN_UI_SLOTS.includes(slot)) return;
			if (pluginName !== null && typeof pluginName !== "string") return;
			await manager.updateConfig({ kind: "assign-slot", slot, pluginName });
			pushConfigEvent();
		},
		uiPluginsRebuild: async ({ name }) => {
			if (manager.safeMode) return { ok: false as const, error: "UI plugins are disabled in safe mode" };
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
		uiPluginsOpenFeedDir: async (args, event) => {
			const name = pluginStateTarget(args);
			if (!name || !isWorkbenchMainFrame(event) || !manager.info(name)?.feeds?.length) return false;
			try {
				return await trust.serve(
					name,
					async () => {
						const dir = await manager.feedDirectory(name);
						return Boolean(dir && isWorkbenchMainFrame(event) && (await shell.openPath(dir)) === "");
					},
					() => isWorkbenchMainFrame(event) && manager.canUseState(name),
				);
			} catch {
				return false;
			}
		},
		uiPluginsWatchFeed: async (args, event) => {
			const owner = requireWorkbench(event);
			const { name, feed, subscriptionId } = args ?? {};
			if (
				typeof name !== "string" ||
				typeof feed !== "string" ||
				typeof subscriptionId !== "string" ||
				!feedSubscriptionId.test(subscriptionId)
			)
				throw new Error("Invalid plugin feed subscription");
			bindFeedOwner(owner);
			cancelFeed(subscriptionId);
			// Bound both subscribed feeds and requests still queued for workbench authorization.
			if (feedSubscriptions.size >= MAX_FEED_SUBSCRIPTIONS) {
				sendToWindow(owner, IpcChannels.UiPluginFeedChanged, {
					subscriptionId,
					snapshot: { status: "unavailable", reason: "subscriptionLimit" },
				});
				return;
			}
			const subscription = { cancel: () => {} };
			feedSubscriptions.set(subscriptionId, subscription);
			const current = () =>
				feedSubscriptions.get(subscriptionId) === subscription && isWorkbenchMainFrame(event);
			const publish = (snapshot: UiPluginFeedSnapshot) => {
				if (!current()) return;
				sendToWindow(owner, IpcChannels.UiPluginFeedChanged, { subscriptionId, snapshot });
				if (snapshot.status === "unavailable" && snapshot.reason !== "watchUnavailable") {
					cancelFeed(subscriptionId);
				}
			};
			try {
				await trust.serve(
					name,
					async () => {
						if (current()) subscription.cancel = manager.watchFeed(name, feed, publish);
					},
					() => current() && manager.canUseState(name),
				);
			} catch {
				publish({ status: "unavailable", reason: "inactive" });
			}
		},
		uiPluginsUnwatchFeed: (args, event) => {
			const owner = requireWorkbench(event);
			if (feedOwner === owner && typeof args?.subscriptionId === "string") cancelFeed(args.subscriptionId);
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
