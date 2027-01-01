import "./pi-package-dir";
import "./dev-agent-dir";
import "./fix-path";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createLogger, initLogging, localSessionPaths, PiBackend } from "@percho/backend";
import { app, Menu, nativeTheme, net, powerMonitor, protocol, screen, session, shell } from "electron";
// Dev/build generate the single-file LAN shell before bundling the main process.
import lanWebHtml from "../lan-web/dist/lan-web/index.html?raw";
import { releaseChannel } from "./app-identity";
import { installAppShutdown } from "./app-shutdown";
import { backgroundsDir } from "./background";
import { registerMediaProtocol } from "./chat-media";
import { initializeIdleSleepPrevention } from "./idle-sleep-prevention";
import { registerIpc } from "./ipc";
import { initLanObserver, type LanObserverHandle } from "./lan";
import { shutdownLoginCallbacks } from "./login-callback-desktop";
import { loadSessionProjectFolders } from "./project-folders";
import { remoteConnectionManager } from "./remote-connection";
import { attachRendererWatchdog } from "./renderer-watchdog";
import { prepareLocalStorage } from "./storage-startup";
import { captureScheduledRunNotification } from "./task-notifications";
import { publishScheduledVoiceOutcome } from "./task-voice-outcomes";
import { desktopPrompt } from "./ui-plugins/desktop-prompt";
import { UiPluginManager, uiPluginsResourcesDir } from "./ui-plugins/manager";
import { pluginsDir } from "./ui-plugins/seeder";
import { loadUiState } from "./ui-state";
import { initUpdater, scheduleAutoUpdateCheck } from "./updater";
import { startUsageStats } from "./usage-stats";
import { applyChromeTheme, createWindow, installMediaPermissions, resolveTheme } from "./window";
import { sanitizeWindowBounds } from "./window-bounds";
import { windowLifecycle } from "./window-lifecycle";

const log = createLogger("main");
let backend: PiBackend;
let uiPluginsManager: UiPluginManager;
let lanObserver: LanObserverHandle | undefined;

// 过滤正常取消操作产生的 AbortError，避免弹出诊断对话框
process.on("uncaughtException", (error) => {
	if (
		error instanceof Error &&
		(error.name === "AbortError" ||
			error.message.includes("aborted") ||
			error.message.includes("Operation aborted"))
	) {
		log.debug("忽略取消操作产生的 AbortError", { message: error.message });
		return;
	}
	// 其他未捕获异常记录日志，不阻止 Electron 默认处理（弹窗 + 崩溃报告）
	log.error("未捕获异常", error);
	// 注意：不要在这里 throw，会导致无限循环；让 Electron 默认处理器接管
});

process.on("unhandledRejection", (reason) => {
	if (
		reason instanceof Error &&
		(reason.name === "AbortError" ||
			reason.message.includes("aborted") ||
			reason.message.includes("Operation aborted"))
	) {
		log.debug("忽略取消操作产生的未处理 Promise rejection", { message: reason.message });
		return;
	}
	// 其他未处理 rejection 记录日志；Node.js 默认只打印警告，不终止进程
	log.error("未处理的 Promise rejection", reason);
});

/** renderer 加载自定义背景图的协议（pi-bg://background/<文件名>，只读 userData/backgrounds/） */
const BG_PROTOCOL = "pi-bg";

protocol.registerSchemesAsPrivileged([
	{
		scheme: "percho-media",
		privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true },
	},
	{ scheme: BG_PROTOCOL, privileges: { standard: true, secure: true, supportFetchAPI: true } },
]);

// Windows/Linux 不显示默认应用菜单（File/Edit/...）；macOS 菜单在系统菜单栏且承担复制粘贴等快捷键，保留
if (process.platform !== "darwin") Menu.setApplicationMenu(null);
// 系统深浅色变化（或用户切换主题导致 themeSource 变更）→ 同步窗口底色与 Windows 窗口按钮覆盖层
nativeTheme.on("updated", () => applyChromeTheme(nativeTheme.themeSource));

app.whenReady().then(async () => {
	installMediaPermissions(session.defaultSession);
	// 必须早于 prepareLocalStorage：它会创建并加载首个文档，后补 handler 对该文档不生效。
	// 自定义背景图协议：pi-bg://background/<文件名> → userData/backgrounds/<文件名>（文件名白名单防路径穿越）
	registerMediaProtocol(() => backend);
	protocol.handle(BG_PROTOCOL, (request) => {
		const name = decodeURIComponent(new URL(request.url).pathname).replace(/^\/+/, "");
		if (!/^[\w.-]+$/.test(name)) return new Response("invalid background name", { status: 400 });
		return net.fetch(pathToFileURL(join(backgroundsDir(), name)).toString());
	});

	if (releaseChannel === "dev") app.dock?.setIcon(join(__dirname, "../../build/icon-dev.png"));
	const uiState = await loadUiState();
	nativeTheme.themeSource = uiState?.theme ?? "system";
	const initialBounds = sanitizeWindowBounds(
		uiState?.windowBounds ?? null,
		screen.getAllDisplays().map((display) => display.workArea),
	);
	const storage = await prepareLocalStorage(resolveTheme(uiState?.theme), initialBounds);
	try {
		initLogging(join(app.getPath("userData"), "logs"));
		log.info("app ready", { version: app.getVersion(), userData: app.getPath("userData") });

		// 隔离验收的主进程位置不同。开发态从 workspace 包定位，安装后使用 ASAR 外的文件。
		const resources = app.isPackaged
			? process.resourcesPath
			: fileURLToPath(new URL("../", import.meta.resolve("@percho/backend")));
		backend = new PiBackend({
			nativeAudio: true,
			localSessionPaths: localSessionPaths(storage.record, storage.selection.legacyRoots),
			agentDocsDir: join(resources, "agent-docs"),
			builtinSkillsDir: join(resources, "skills"),
			// Windows 同时启用 Bash 与 PowerShell；只做增量选择，保留其他默认工具与扩展工具。
			tools: process.platform === "win32" ? ["+bash", "+powershell"] : undefined,
			// 桌面端集成：UI 插件技能目录和系统提示词段落
			// MCP OAuth 授权页交给系统浏览器（官方内置 mcp 扩展用；缺省则扩展自行回落到平台默认浏览器）
			openExternal: (url) => shell.openExternal(url),
			desktopIntegration: {
				appendSystemPrompt: desktopPrompt(pluginsDir()),
				additionalSkillPaths: [join(uiPluginsResourcesDir(), "skills")],
				loadProjectFolders: loadSessionProjectFolders,
			},
		});
		await backend.init();
		const { selection } = storage;
		await backend
			.startMemory(
				!selection.custom && selection.target === join(selection.home, ".percho", "agent")
					? join(selection.home, ".percho", "memory")
					: join(selection.target, "memory"),
			)
			.catch((error) => log.error("Memory unavailable", error));
		attachRendererWatchdog(backend);

		lanObserver = initLanObserver(
			backend,
			join(app.getPath("userData"), "lan-observer.json"),
			lanWebHtml,
			join(app.getPath("userData"), "lan-audit.jsonl"),
		);
		uiPluginsManager = new UiPluginManager(app.commandLine.hasSwitch("disable-ui-plugins"));
		await uiPluginsManager.init();
		initializeIdleSleepPrevention(uiState?.preventIdleSleep === true);
		registerIpc(backend, uiPluginsManager, lanObserver);
		backend.onScheduledRunFinished(publishScheduledVoiceOutcome);
		// A locked or damaged scheduler must not prevent access to ordinary chats.
		await backend
			.startSchedules(captureScheduledRunNotification)
			.catch((error) => log.error("Scheduled tasks unavailable", error));
		powerMonitor.on("suspend", () => backend?.suspendSchedules());
		powerMonitor.on("resume", () => {
			void backend?.resumeSchedules().catch((error) => log.error("Scheduled task recovery failed", error));
		});
		await initUpdater();
		scheduleAutoUpdateCheck();
		startUsageStats();
		storage.launchWorkbench();
		windowLifecycle.start();
		void lanObserver.restore().catch((error) => log.error("LAN observer recovery failed", error));

		app.on("activate", () => {
			if (windowLifecycle.isQuitting || windowLifecycle.showMainWindow()) return;
			createWindow(resolveTheme(nativeTheme.themeSource), initialBounds);
		});
	} catch (error) {
		storage.failWorkbench(error);
	}
});

app.on("window-all-closed", () => {
	if (process.platform !== "darwin" && !windowLifecycle.isQuitting) app.quit();
});

installAppShutdown(app, async () => {
	windowLifecycle.markQuitting();
	uiPluginsManager?.disposeWatcher();
	const results = await Promise.allSettled([
		shutdownLoginCallbacks(),
		backend?.shutdown(),
		lanObserver?.stop(),
		remoteConnectionManager.shutdown(),
		uiPluginsManager?.pluginState.shutdown(),
	]);
	for (const result of results)
		if (result.status === "rejected") log.warn("quit cleanup failed", result.reason);
});
