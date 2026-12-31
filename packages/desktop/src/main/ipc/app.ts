import { writeFile } from "node:fs/promises";
import { type PiBackend, resolveExistingPath } from "@percho/backend";
import { APP_CHANNELS, type EnvironmentHandlers, environmentEntityRef } from "@percho/shared";
import { app, dialog, type IpcMainInvokeEvent, nativeTheme, shell } from "electron";
import { releaseChannel } from "../app-identity";
import { pickBackgroundImage } from "../background";
import { mediaHandlers } from "../chat-media";
import { cancelComposerEditMenu, showComposerEditMenu } from "../composer-edit-menu";
import { dictate } from "../dictation/service";
import { loadEnvironmentUiState, saveEnvironmentUiState } from "../environment-ui-state";
import { setIdleSleepPrevention } from "../idle-sleep-prevention";
import { cancelLoginCallback, setLoginCallbackLanguage, startLoginCallback } from "../login-callback-desktop";
import { nativeNotifications } from "../native-notifications";
import { pendingActionsWindowCommand } from "../pending-actions-window";
import { loadProjectFolders, saveProjectFolders } from "../project-folders";
import { readSpeech } from "../reading/service";
import {
	beginIsolatedSessionSwitchProbe,
	finishIsolatedSessionSwitchProbe,
	getSessionSwitchFixtures,
} from "../session-switch-diagnostics";
import { setTaskNotificationNavigationReady } from "../task-notifications";
import { loadUiState, saveUiState } from "../ui-state";
import {
	buildUpdateDiagnosticReport,
	checkForUpdates,
	downloadUpdate,
	getUpdateDiagnostics,
	installUpdate,
} from "../updater";
import { getUsageStatsEnabled, setUsageStatsEnabled } from "../usage-stats";
import { windowLifecycle } from "../window-lifecycle";
import { getWorkbenchWindow, isWorkbenchMainFrame } from "../workbench-window";
import { registerInvokeHandlers } from "./invoke";

/** 项目仓库地址（帮助跳转 + 关于页） */
const REPO_URL = "https://github.com/Jaxton07/percho";

function requireWorkbenchQuitSource(event?: IpcMainInvokeEvent): void {
	if (!isWorkbenchMainFrame(event)) throw new Error("Invalid quit confirmation source");
}

/** Native file actions must never interpret a remote UI reference as a local path. */
function localDirectory(cwd: string | null): string | null {
	if (cwd === null) return null;
	const reference = environmentEntityRef(cwd);
	if (reference.environment.kind !== "local") throw new Error("Remote paths cannot be opened by the desktop");
	return reference.id;
}

/**
 * 应用域：窗口级功能（不依赖 PiBackend 会话状态的部分也在此，backend 参数仅为对齐签名）。
 * tabs/ui-state 持久化、背景图、更新、文件/目录对话框、git 分支、外链与应用信息。
 */
export function registerAppIpc(backend: PiBackend, execution: EnvironmentHandlers): void {
	registerInvokeHandlers(APP_CHANNELS, {
		...execution,
		...mediaHandlers(backend),
		windowPendingActions: ({ command }, event) => pendingActionsWindowCommand(command, event),
		getMemoryModel: () => backend.getMemoryModel(),
		previewMemory: ({ range }) => backend.previewMemory(range),
		memorySource: ({ id }) => backend.memorySource(id),
		memoryLog: ({ id }) => backend.memoryLog(id),
		getMemory: () => backend.getMemory(),
		memoryCommand: ({ command }) => backend.memoryCommand(command),
		startLoginCallback,
		cancelLoginCallback,
		getSessionSwitchFixtures,
		beginSessionSwitchProbe: beginIsolatedSessionSwitchProbe,
		finishSessionSwitchProbe: async () => ({
			...(await finishIsolatedSessionSwitchProbe()),
			source: backend.getSessionSourceStats(),
		}),
		setTaskNotificationNavigationReady,
		setNotificationLanguage: ({ language }) => {
			nativeNotifications.setLanguage(language);
			windowLifecycle.setLanguage(language);
			setLoginCallbackLanguage(language);
		},
		testTaskNotification: () => nativeNotifications.send("test"),
		dictate,
		readSpeech,
		showComposerEditMenu,
		cancelComposerEditMenu,
		loadEnvironmentUiState,
		saveEnvironmentUiState: ({ state }) => saveEnvironmentUiState(state),
		saveFileDialog: async ({ defaultName, content }) => {
			const window = getWorkbenchWindow();
			if (!window) return null;
			const result = await dialog.showSaveDialog(window, {
				defaultPath: defaultName,
				filters: [{ name: "All Files", extensions: ["*"] }],
			});
			if (result.canceled || !result.filePath) return null;
			await writeFile(result.filePath, content, "utf-8");
			return result.filePath;
		},
		pickDirectory: async () => {
			const window = getWorkbenchWindow();
			if (!window) return null;
			const result = await dialog.showOpenDialog(window, {
				properties: ["openDirectory", "createDirectory"],
			});
			return result.canceled ? null : (result.filePaths[0] ?? null);
		},
		loadProjectFolders: ({ cwd }) => loadProjectFolders(cwd),
		saveProjectFolders: ({ cwd, folders }) => saveProjectFolders(cwd, folders),
		openExternal: ({ url }) => {
			// 只允许 http(s) 链接，防 file:// 等协议滥用
			if (typeof url === "string" && /^https?:\/\//.test(url)) return shell.openExternal(url);
		},
		// 三个路径动作共用一套解析（相对/~/file:// 锚点归一，不存在直接抛错 → toast 显示原因）
		openPath: async ({ target, cwd }) => {
			const error = await shell.openPath(resolveExistingPath(target, localDirectory(cwd)));
			if (error) throw new Error(error);
		},
		revealPath: ({ target, cwd }) => {
			shell.showItemInFolder(resolveExistingPath(target, localDirectory(cwd)));
		},
		getAppInfo: (): import("@percho/shared").AppInfo => ({
			name: app.getName(),
			releaseChannel,
			version: app.getVersion(),
			electron: process.versions.electron ?? "",
			chrome: process.versions.chrome ?? "",
			node: process.versions.node ?? "",
			platform: process.platform,
			arch: process.arch,
			repoUrl: REPO_URL,
		}),
		loadUiState: () => loadUiState(),
		saveUiState: async ({ state }) => {
			if (typeof state.taskNotificationsEnabled === "boolean")
				nativeNotifications.setEnabled(state.taskNotificationsEnabled);
			// 主题变更 → 对齐 main 原生主题（themeSource 赋值触发 updated 事件，窗口底色/Windows 按钮覆盖层随之刷新）
			if (state.theme) nativeTheme.themeSource = state.theme;
			await saveUiState(state);
			if (typeof state.preventIdleSleep === "boolean") setIdleSleepPrevention(state.preventIdleSleep);
		},
		pickBackgroundImage: async () => {
			const window = getWorkbenchWindow();
			return window ? pickBackgroundImage(window) : null;
		},
		checkForUpdates: () => checkForUpdates(),
		downloadUpdate: () => downloadUpdate(),
		installUpdate: () => installUpdate(),
		getUpdateDiagnostics: () => getUpdateDiagnostics(),
		getUsageStatsEnabled,
		setUsageStatsEnabled,
		exportUpdateDiagnostics: async () => {
			const window = getWorkbenchWindow();
			if (!window) return null;
			const result = await dialog.showSaveDialog(window, {
				defaultPath: `percho-update-diagnostics-${new Date().toISOString().slice(0, 10)}.json`,
				filters: [{ name: "JSON", extensions: ["json"] }],
			});
			if (result.canceled || !result.filePath) return null;
			await writeFile(result.filePath, JSON.stringify(await buildUpdateDiagnosticReport(), null, 2), "utf8");
			return result.filePath;
		},
		// 退出确认的回执与操作只作用于对应请求。
		setQuitGuard: (args, event) => {
			requireWorkbenchQuitSource(event);
			windowLifecycle.setQuitGuard(args.enabled);
		},
		quitDialogShown: (args, event) => {
			requireWorkbenchQuitSource(event);
			windowLifecycle.ackQuitDialog(args.requestId);
		},
		confirmQuit: (args, event) => {
			requireWorkbenchQuitSource(event);
			windowLifecycle.confirmQuit(args.requestId);
		},
		cancelQuit: (args, event) => {
			requireWorkbenchQuitSource(event);
			windowLifecycle.cancelQuit(args.requestId);
		},
	});
}
