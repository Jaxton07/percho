import { createExecutionHandlers, type PiBackend } from "@percho/backend";
import {
	COLLABORATION_CHANNELS,
	EXTENSION_DIALOG_CHANNELS,
	IpcChannels,
	LOCAL_ENVIRONMENT,
	MCP_CHANNELS,
	REMOTE_CHANNELS,
	SETTINGS_CHANNELS,
	UI_WORKBENCH_TRUST_COPY,
} from "@percho/shared";
import { app, dialog } from "electron";
import { ensureDailyDir } from "../daily";
import { setEnvironmentUiAuthorization } from "../environment-ui-state";
import type { LanObserverHandle } from "../lan";
import { initializeNativeNotifications, nativeNotifications } from "../native-notifications";
import { remoteConnectionManager } from "../remote-connection";
import { logRendererRemoteDiagnostic } from "../remote-diagnostics";
import { discoverSshAliases } from "../ssh-config";
import {
	initializeTaskNotifications,
	observeTaskNotification,
	pendingInteractionNotifications,
} from "../task-notifications";
import { loadUiPluginsConfig } from "../ui-plugins/config";
import type { UiPluginManager } from "../ui-plugins/manager";
import { UiWorkbenchTrust } from "../ui-plugins/workbench-trust";
import { loadUiState } from "../ui-state";
import { onUpdateState } from "../updater";
import { registerAppIpc } from "./app";
import { registerInvokeHandlers } from "./invoke";
import { registerLanIpc } from "./lan";
import { registerPackagesIpc } from "./packages";
import { forward, sendToRenderer } from "./send";
import { registerSessionsIpc } from "./sessions";
import { registerUiPluginManagementIpc, registerUiPluginsIpc } from "./ui-plugins";

/**
 * IPC 注册组合入口：仅需转发的执行域直接使用同一张处理表，
 * 这里只做拼装 + backend/updater 事件转发到 renderer。
 */
export function registerIpc(
	backend: PiBackend,
	uiPluginsManager: UiPluginManager,
	lan: LanObserverHandle,
): void {
	initializeNativeNotifications();
	initializeTaskNotifications();
	nativeNotifications.restoreEnabled(async () => (await loadUiState())?.taskNotificationsEnabled ?? true);
	const trust = new UiWorkbenchTrust(
		loadUiPluginsConfig,
		(names) => uiPluginsManager.updateConfig({ kind: "trust-workbench", names }),
		async (names) => {
			const copy = UI_WORKBENCH_TRUST_COPY[app.getLocale().startsWith("zh") ? "zh" : "en"];
			const result = await dialog.showMessageBox({
				type: "question",
				title: copy.title,
				message: copy.title,
				detail: `${copy.detail}\n\n${names.join("\n")}`,
				buttons: [copy.cancel, copy.allow],
				defaultId: 0,
				cancelId: 0,
				noLink: true,
			});
			return result.response === 1;
		},
		(name) => uiPluginsManager.info(name)?.builtin === true,
	);
	const authorizeRemote = () => (uiPluginsManager.safeMode ? Promise.resolve() : trust.authorizeRemote());
	setEnvironmentUiAuthorization(authorizeRemote);
	void remoteConnectionManager.startAutoConnect(authorizeRemote);
	registerInvokeHandlers(REMOTE_CHANNELS, {
		remoteReportDiagnostic: logRendererRemoteDiagnostic,
		remoteListSshAliases: () => discoverSshAliases(),
		remoteAuthGuide: ({ environment }) => remoteConnectionManager.authGuide(environment),
		remoteGetCatalog: () => remoteConnectionManager.getCatalog(),
		remoteSetStartupAutoConnect: (command) => remoteConnectionManager.setStartupAutoConnect(command),
		remoteAdd: (command) => remoteConnectionManager.add(command),
		remoteResetCatalog: (command) => remoteConnectionManager.resetCatalog(command),
		remoteStopService: (command) => remoteConnectionManager.stopService(command),
		remotePreflight: (command) => {
			trust.resetDecline();
			return remoteConnectionManager.preflight(command);
		},
		remoteForget: (command) => remoteConnectionManager.forget(command),
		remoteCheckOperation: ({ operationId }) => remoteConnectionManager.checkOperation(operationId),
		remoteDismissOperation: ({ operationId }) => remoteConnectionManager.dismissOperation(operationId),
		remoteGetStatus: () => remoteConnectionManager.getStatus(),
		remoteDisconnect: (command) => remoteConnectionManager.disconnect(command),
		remoteInstall: (command) => remoteConnectionManager.installAndConnect(command),
		remoteConfirmTarget: (command) => remoteConnectionManager.confirmTarget(command),
		remotePrepareInstall: (command) => {
			trust.resetDecline();
			return remoteConnectionManager.prepareInstall(command);
		},
		remoteConnect: (command) => {
			trust.resetDecline();
			return remoteConnectionManager.connect(command);
		},
		remoteReconnect: (command) => {
			trust.resetDecline();
			return remoteConnectionManager.reconnect(command);
		},
	});
	const execution = createExecutionHandlers(backend, { getDailyDir: ensureDailyDir });
	registerSessionsIpc(backend, execution);
	registerInvokeHandlers(MCP_CHANNELS, execution);
	registerInvokeHandlers(SETTINGS_CHANNELS, execution);
	registerInvokeHandlers(COLLABORATION_CHANNELS, execution);
	registerInvokeHandlers(EXTENSION_DIALOG_CHANNELS, execution);
	registerPackagesIpc(execution);
	registerAppIpc(backend, execution);
	registerUiPluginsIpc(uiPluginsManager, trust);
	registerUiPluginManagementIpc(uiPluginsManager, trust);
	registerLanIpc(lan);
	// 热重载 watcher：插件源码变更 → 重建 → 推 changed 事件（renderer 经 loader reloadPlugin 热替换）
	uiPluginsManager.startWatcher((name) => {
		sendToRenderer(IpcChannels.UiPluginsEvent, { kind: "changed", name });
	});

	// onEvent 载荷是 (sessionId, event) → 信封封装，不透明传，单行保留
	backend.onEvent((sessionId, event, sequence) => {
		observeTaskNotification(
			LOCAL_ENVIRONMENT,
			{ sessionId, event, sequence: sequence ?? backend.getSessionEventSequence(sessionId) },
			() => backend.getLoadedSessions().find((summary) => summary.meta.sessionId === sessionId)?.meta,
			backend.isScheduledSessionRunning(sessionId),
		);
		sendToRenderer(IpcChannels.Event, {
			sessionId,
			event,
			sequence: backend.getSessionEventSequence(sessionId),
		});
	});
	backend.onPermissionRequest((request) =>
		pendingInteractionNotifications.request({
			environment: LOCAL_ENVIRONMENT,
			sessionId: request.sessionId,
			interaction: { id: request.id, kind: "permission" },
		}),
	);
	backend.onPermissionResolved((result) =>
		pendingInteractionNotifications.resolve({
			environment: LOCAL_ENVIRONMENT,
			sessionId: result.sessionId,
			interaction: { id: result.requestId, kind: "permission" },
		}),
	);
	backend.onExtensionDialogRequest((request) =>
		pendingInteractionNotifications.request({
			environment: LOCAL_ENVIRONMENT,
			sessionId: request.sessionId,
			interaction: { id: request.id, kind: "dialog" },
		}),
	);
	backend.onExtensionDialogResolved((result) =>
		pendingInteractionNotifications.resolve({
			environment: LOCAL_ENVIRONMENT,
			sessionId: result.sessionId,
			interaction: { id: result.requestId, kind: "dialog" },
		}),
	);
	forward(backend.onPermissionRequest.bind(backend), IpcChannels.PermissionRequest);
	// 权限裁决也回投渲染端：LAN 远程应答 / 其他来源应答时桌面卡片要同步撤掉
	forward(backend.onPermissionResolved.bind(backend), IpcChannels.PermissionResolved);
	forward(backend.onTrustRequest.bind(backend), IpcChannels.TrustRequest);
	forward(backend.onTrustResolved.bind(backend), IpcChannels.TrustResolved);
	// 扩展对话框四事件：请求/结算/notify/草稿预填（issue #45）
	forward(backend.onExtensionDialogRequest.bind(backend), IpcChannels.ExtensionDialogRequest);
	forward(backend.onExtensionDialogResolved.bind(backend), IpcChannels.ExtensionDialogResolved);
	forward(backend.onExtensionNotify.bind(backend), IpcChannels.ExtensionNotify);
	forward(backend.onExtensionEditorText.bind(backend), IpcChannels.ExtensionEditorText);
	forward(backend.onLoginEvent.bind(backend), IpcChannels.SettingsLoginEvent);
	forward(backend.onSkillRefresh.bind(backend), IpcChannels.SkillRefresh);
	forward(backend.onMcpServersChanged.bind(backend), IpcChannels.McpServersChanged);
	// 频道订阅快照变化（spec D1）：payload 自带 generation+revision，renderer 自行判新旧
	forward(backend.onChannelSubscriptionsChanged.bind(backend), IpcChannels.ChannelSubscriptionsChanged);
	forward(backend.onMemoryChanged.bind(backend), IpcChannels.MemoryChanged);
	forward(backend.onScheduleChanged.bind(backend), IpcChannels.ScheduleChanged);
	forward(backend.onChannelDataChanged.bind(backend), IpcChannels.ChannelDataChanged);
	forward(backend.onSessionCatalogChanged.bind(backend), IpcChannels.SessionCatalogChanged);
	forward(onUpdateState, IpcChannels.UpdateEvent);
}
