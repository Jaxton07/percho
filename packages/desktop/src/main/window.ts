import { join } from "node:path";
import type { Rect, ThemeMode } from "@percho/shared";
import { BrowserWindow, nativeTheme, shell } from "electron";
import { attachComposerEditMenu } from "./composer-edit-menu";
import { attachLoginCallbacks } from "./login-callback-desktop";
import { pendingActionsPopup } from "./pending-actions-window";
import { taskNotificationNavigation } from "./task-notifications";
import { petPopup } from "./ui-plugins/pet-windows";
import { saveUiState, saveUiStateSync } from "./ui-state";
import {
	BOUNDS_SAVE_DEBOUNCE_MS,
	WINDOW_DEFAULT_HEIGHT,
	WINDOW_DEFAULT_WIDTH,
	WINDOW_MIN_HEIGHT,
	WINDOW_MIN_WIDTH,
} from "./window-bounds";
import { windowLifecycle } from "./window-lifecycle";
import { lockWindowZoom } from "./window-zoom";
import { getWorkbenchWindow, registerWorkbenchWindow } from "./workbench-window";

const __dirname = import.meta.dirname;

/** 窗口启动底色跟随主题，避免深色模式下启动白闪（也是开屏动画的底色）。与 renderer bg-canvas 同色 */
function windowBackground(theme: "dark" | "light"): string {
	return theme === "dark" ? "#17171a" : "#fafafa";
}

/** 解析保存的主题为明确的深浅色（system 时跟随系统），窗口底色与 ?theme= 传参同源 */
export function resolveTheme(theme: ThemeMode | undefined): "dark" | "light" {
	return theme === "dark" || (theme !== "light" && nativeTheme.shouldUseDarkColors) ? "dark" : "light";
}

/**
 * Windows frameless 窗口右上角的系统按钮（最小化/最大化/关闭）覆盖层参数。
 * 颜色与顶栏 bg-canvas 一致保证无色差；height 与顶栏 h-12（48px）对齐让按钮垂直居中。
 */
function titleBarOverlay(theme: "dark" | "light"): Electron.TitleBarOverlay {
	return {
		color: windowBackground(theme),
		symbolColor: theme === "dark" ? "#fafafa" : "#17171a",
		height: 48,
	};
}

/** 主题切换后同步窗口底色与 Windows 窗口按钮覆盖层（macOS 红绿灯由系统绘制，无需处理） */
export function applyChromeTheme(mode: ThemeMode): void {
	const window = getWorkbenchWindow();
	if (!window) return;
	const resolved = resolveTheme(mode);
	window.setBackgroundColor(windowBackground(resolved));
	if (process.platform === "win32") window.setTitleBarOverlay(titleBarOverlay(resolved));
}

function allowedWindowPermission(permission: string) {
	return [
		"clipboard-read",
		"clipboard-sanitized-write",
		"fullscreen",
		"notifications",
		"openExternal",
		"pointerLock",
	].includes(permission);
}

export function createWindow(
	theme: "dark" | "light" = "light",
	bounds: Rect | null = null,
	startup?: { isPreparing: () => boolean; onClose: () => void },
): BrowserWindow {
	const window = new BrowserWindow({
		// 有持久化 bounds 就用它（已过 `sanitizeWindowBounds` 屏幕校验），否则走默认尺寸 + 系统摆放
		...(bounds
			? { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height }
			: { width: WINDOW_DEFAULT_WIDTH, height: WINDOW_DEFAULT_HEIGHT }),
		minWidth: WINDOW_MIN_WIDTH,
		minHeight: WINDOW_MIN_HEIGHT,
		show: false,
		// macOS：hiddenInset 红绿灯嵌入顶栏；Windows：frameless + 右上角系统按钮覆盖层；
		// Linux 不支持覆盖层，保留原生框架（不指定 titleBarStyle）
		...(process.platform === "darwin"
			? { titleBarStyle: "hiddenInset" as const, trafficLightPosition: { x: 16, y: 16 } }
			: {}),
		...(process.platform === "win32"
			? { titleBarStyle: "hidden" as const, titleBarOverlay: titleBarOverlay(theme) }
			: {}),
		backgroundColor: windowBackground(theme),
		webPreferences: {
			preload: join(__dirname, "../preload/index.cjs"),
			contextIsolation: true,
			nodeIntegration: false,
			sandbox: true,
			// 页面不可见（最小化/锁屏/屏保）时不节流 setTimeout 等 timer：
			// agent 后台跑任务时的提醒计时（voice-alerts 安静窗口）不能被 Chromium 后台节流推迟到每分钟一次
			backgroundThrottling: false,
		},
	});

	registerWorkbenchWindow(window);
	windowLifecycle.bind(window);
	lockWindowZoom(window);
	attachComposerEditMenu(window);
	attachLoginCallbacks(window);
	window.once("ready-to-show", () => {
		if (windowLifecycle.isQuitting || window.isDestroyed()) return;
		window.show();
		// macOS 首次 show() 会把窗口 x 抬到 ≥221 DIP（≈15% 屏宽，详见 docs/PITFALLS.md 与 IMPL-NOTES X1）——
		// 传参没错，是系统的窗口位置约束。**已显示的窗口 setBounds 不受此限**，所以显示后校准一次。
		// show() 与本句同一 tick 完成（中间没有渲染机会），不会看到「先从 221 跳到目标位」（实测见 IMPL-NOTES）。
		if (bounds && (window.getBounds().x !== bounds.x || window.getBounds().y !== bounds.y)) {
			window.setBounds(bounds);
		}
	});

	// 只记住工作台的普通尺寸（而不是最大化、全屏时的 getBounds()）。
	// 拖动和缩放期间防抖；macOS 的 window.resizeTo 不触发 resized/moved。
	let boundsTimer: NodeJS.Timeout | undefined;
	const scheduleBoundsPersist = () => {
		if (startup?.isPreparing()) return;
		clearTimeout(boundsTimer);
		boundsTimer = setTimeout(() => {
			boundsTimer = undefined;
			void saveUiState({ windowBounds: window.getNormalBounds() }).catch(() => {
				// saveUiState 已记录错误，不抛出未处理的 rejection。
			});
		}, BOUNDS_SAVE_DEBOUNCE_MS);
	};
	window.on("resize", scheduleBoundsPersist);
	window.on("move", scheduleBoundsPersist);

	// 新文档开始加载（重载/HMR）→ 旧 guard 失效，等 renderer 重新挂载后再接管
	window.webContents.on("did-start-loading", () => {
		taskNotificationNavigation.setReady(false);
		windowLifecycle.setQuitGuard(false);
	});
	window.once("closed", () => {
		clearTimeout(boundsTimer);
		taskNotificationNavigation.setReady(false);
	});

	// 询问可能被系统取消；只有真正结束会话时才进入不可逆退出状态。
	if (process.platform === "win32") window.on("session-end", () => windowLifecycle.markQuitting());

	// 普通关窗与真正退出分离；存储准备仍优先沿用安全关闭流程。
	window.on("close", (event) => {
		// No navigation writes or macOS hide semantics until data preparation has completed.
		if (!windowLifecycle.isQuitting && startup?.isPreparing()) {
			event.preventDefault();
			startup.onClose();
			return;
		}
		// 隐藏或退出前同步补存最后一次变动；未完成存储准备时不写窗口偏好。
		if (!startup?.isPreparing() && boundsTimer) {
			clearTimeout(boundsTimer);
			boundsTimer = undefined;
			saveUiStateSync({ windowBounds: window.getNormalBounds() });
		}
		windowLifecycle.handleClose(event);
	});

	// 聊天中的相对链接不能导航主窗口：否则按 app.asar/out/renderer/ 解析，找不到即白屏。
	// will-navigate 仅针对页面发起的导航，不拦启动时的 loadURL/loadFile。
	window.webContents.session.setPermissionCheckHandler((contents, permission, _origin, details) => {
		if (permission !== "media") return allowedWindowPermission(permission);
		return contents === getWorkbenchWindow()?.webContents && details.mediaType === "audio";
	});
	window.webContents.session.setPermissionRequestHandler((contents, permission, respond, details) => {
		if (permission !== "media") {
			respond(allowedWindowPermission(permission));
			return;
		}
		respond(
			contents === getWorkbenchWindow()?.webContents &&
				details.isMainFrame &&
				"mediaTypes" in details &&
				details.mediaTypes?.length === 1 &&
				details.mediaTypes[0] === "audio",
		);
	});
	window.webContents.on("will-navigate", (event) => event.preventDefault());
	window.webContents.setWindowOpenHandler((details) => {
		const popup =
			pendingActionsPopup(window, details.url, details.frameName) ??
			petPopup(window, details.url, details.frameName);
		if (popup) return popup;
		// 新窗口也不交给 Electron 内嵌打开；仅安全的网页协议交给系统浏览器。
		if (/^https?:\/\//i.test(details.url)) void shell.openExternal(details.url);
		return { action: "deny" };
	});

	// 已解析主题经 query 传给 renderer（bootstrap-theme.ts 首帧前写入 data-theme）
	if (process.env.ELECTRON_RENDERER_URL) {
		const url = new URL(process.env.ELECTRON_RENDERER_URL);
		url.searchParams.set("theme", theme);
		if (startup) url.searchParams.set("storage-startup", "1");
		void window.loadURL(url.toString());
	} else {
		void window.loadFile(join(__dirname, "../renderer/index.html"), {
			query: { theme, ...(startup ? { "storage-startup": "1" } : {}) },
		});
	}

	return window;
}
