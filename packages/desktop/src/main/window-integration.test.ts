import type { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { runInThisContext } from "node:vm";
import { APP_CHANNELS, environmentInvocation, IpcChannels, LOCAL_ENVIRONMENT } from "@percho/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const fake = vi.hoisted(() => ({
	dir: "",
	sdk: null as any,
	handlers: new Map<string, (...args: any[]) => any>(),
	windows: [] as any[],
	focused: undefined as Electron.BrowserWindow | undefined,
	trays: [] as any[],
	quit: vi.fn(),
	cleanup: vi.fn(),
}));
vi.mock("node:module", async (original) => {
	const actual = await original<typeof import("node:module")>();
	return {
		...actual,
		createRequire: (url: string) => {
			const require = actual.createRequire(url);
			return Object.assign(
				(id: string) => (id === "electron-updater" ? { autoUpdater: fake.sdk } : require(id)),
				require,
			);
		},
	};
});
vi.mock("./app-identity", () => ({
	supportsUpdates: true,
	appIdentity: { name: "Percho" },
	releaseChannel: "stable",
}));
vi.mock("./composer-edit-menu", () => ({
	attachComposerEditMenu: vi.fn(),
	showComposerEditMenu: vi.fn(),
	cancelComposerEditMenu: vi.fn(),
}));
vi.mock("./ui-state", () => ({ loadUiState: vi.fn(), saveUiState: vi.fn(), saveUiStateSync: vi.fn() }));
vi.mock("electron", async () => {
	const { EventEmitter } = await import("node:events");
	const app = Object.assign(new EventEmitter(), {
		getPath: () => fake.dir,
		getVersion: () => "1.0.0",
		getLocale: () => "en",
		getAppMetrics: () => [],
		getName: () => "Percho",
		isPackaged: true,
		quit: () => {
			fake.quit();
			for (const w of fake.windows) if (!w.isDestroyed()) w.close();
			app.emit("before-quit");
			app.emit("quit", {}, 0);
		},
	});
	class BrowserWindow extends EventEmitter {
		visible = false;
		destroyed = false;
		webContents = Object.assign(new EventEmitter(), {
			send: vi.fn(),
			mainFrame: {},
			reload: vi.fn(),
			isDestroyed: () => this.destroyed,
			setWindowOpenHandler: vi.fn(),
			setZoomFactor: vi.fn(),
			setVisualZoomLevelLimits: vi.fn().mockResolvedValue(undefined),
			executeJavaScript: vi.fn().mockResolvedValue(undefined),
		});
		show = vi.fn(() => {
			this.visible = true;
		});
		hide = vi.fn(() => {
			this.visible = false;
		});
		focus = vi.fn(() => {
			fake.focused = this as unknown as Electron.BrowserWindow;
		});
		loadFile = vi.fn();
		loadURL = vi.fn();
		setBackgroundColor = vi.fn();
		setTitleBarOverlay = vi.fn();
		getNormalBounds = vi.fn(() => ({ x: 40, y: 60, width: 1000, height: 700 }));
		constructor(readonly options: Electron.BrowserWindowConstructorOptions) {
			super();
			fake.windows.push(this);
			app.emit("web-contents-created", {}, this.webContents);
			app.emit("browser-window-created", {}, this);
		}
		isDestroyed() {
			return this.destroyed;
		}
		isMinimized() {
			return false;
		}
		isVisible() {
			return this.visible;
		}
		isFocused() {
			return fake.focused === (this as unknown as Electron.BrowserWindow);
		}
		close() {
			let prevented = false;
			this.emit("close", {
				preventDefault: () => {
					prevented = true;
				},
			});
			if (!prevented) this.destroy();
		}
		destroy() {
			this.destroyed = true;
			this.emit("closed");
		}
		static getFocusedWindow() {
			return fake.focused ?? null;
		}
		static getAllWindows() {
			return fake.windows.filter((w) => !w.destroyed);
		}
	}
	class Tray extends EventEmitter {
		destroyed = false;
		menu: Electron.MenuItemConstructorOptions[] = [];
		constructor() {
			super();
			fake.trays.push(this);
		}
		setToolTip() {}
		setContextMenu(menu: { template: Electron.MenuItemConstructorOptions[] }) {
			this.menu = menu.template;
		}
		isDestroyed() {
			return this.destroyed;
		}
		destroy() {
			this.destroyed = true;
		}
	}
	return {
		app,
		BrowserWindow,
		Tray,
		autoUpdater: new EventEmitter(),
		ipcMain: { handle: (channel: string, fn: any) => fake.handlers.set(channel, fn) },
		Menu: { buildFromTemplate: (template: any) => ({ template }), getApplicationMenu: () => null },
		nativeImage: { createFromPath: () => ({ isEmpty: () => false }) },
		nativeTheme: {},
		shell: {},
		dialog: {
			showOpenDialog: vi.fn().mockResolvedValue({ canceled: true, filePaths: [] }),
			showSaveDialog: vi.fn().mockResolvedValue({ canceled: true }),
		},
	};
});
const platform = Object.getOwnPropertyDescriptor(process, "platform");
const resources = Object.getOwnPropertyDescriptor(process, "resourcesPath");
beforeEach(() => {
	vi.resetModules();
	vi.clearAllMocks();
	fake.handlers.clear();
	fake.windows = [];
	fake.focused = undefined;
	fake.trays = [];
	Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
	let root = realpathSync(join(import.meta.dirname, "../../../.."));
	for (const part of [".local", "tmp", "pet-workbench"]) {
		root = join(root, part);
		mkdirSync(root, { recursive: true });
		if (realpathSync(root) !== root) throw new Error(`Redirected test directory: ${root}`);
	}
	fake.dir = mkdtempSync(join(root, "case-"));
	Object.defineProperty(process, "resourcesPath", { configurable: true, value: join(fake.dir, "resources") });
});
afterEach(async () => {
	const { windowLifecycle } = await import("./window-lifecycle");
	windowLifecycle.markQuitting();
	if (platform) Object.defineProperty(process, "platform", platform);
	if (resources) Object.defineProperty(process, "resourcesPath", resources);
	else Reflect.deleteProperty(process, "resourcesPath");
	rmSync(fake.dir, { recursive: true, force: true });
});

async function setup(withAuxiliary = false) {
	const { createWindow } = await import("./window");
	const { windowLifecycle } = await import("./window-lifecycle");
	const { app, autoUpdater, BrowserWindow } = await import("electron");
	app.removeAllListeners();
	autoUpdater.removeAllListeners();
	app.on("quit", fake.cleanup);
	const auxiliary = withAuxiliary ? new BrowserWindow({ transparent: true, show: true }) : undefined;
	const window = createWindow();
	window.emit("ready-to-show");
	auxiliary?.focus();
	windowLifecycle.start();
	return { window, app, auxiliary };
}
function action(label: string) {
	const item = fake.trays[0].menu.find((entry: any) => entry.label === label);
	item.click();
}
function requestId(window: Electron.BrowserWindow): string {
	return vi
		.mocked(window.webContents.send)
		.mock.calls.filter((call) => call[0] === IpcChannels.QuitRequested)
		.at(-1)?.[1].requestId as string;
}
function invoke(channel: string, args: unknown, window?: Electron.BrowserWindow) {
	const handler = fake.handlers.get(channel);
	if (!handler) throw new Error(`Missing ${channel}`);
	return handler({ sender: window?.webContents, senderFrame: window?.webContents.mainFrame }, args);
}

it("routes workbench events, notification navigation and native dialogs independently of window order and focus", async () => {
	Object.defineProperty(process, "platform", { configurable: true, value: "darwin" });
	const { window, auxiliary } = await setup(true);
	const { BrowserWindow, dialog } = await import("electron");
	const { registerAppIpc } = await import("./ipc/app");
	const { sendToRenderer } = await import("./ipc/send");
	const { taskNotificationNavigation } = await import("./task-notifications");
	const backend = {} as never;
	const execution = (await import("@percho/backend")).createExecutionHandlers(backend, {
		getDailyDir: async () => "/isolated/daily",
	});
	const git = vi.fn(async () => "injected-branch");
	registerAppIpc(backend, { ...execution, getGitBranch: git });
	expect(
		await invoke(
			APP_CHANNELS.getDailyDir.channel,
			environmentInvocation(LOCAL_ENVIRONMENT, undefined),
			window,
		),
	).toBe("/isolated/daily");
	expect(
		await invoke(
			APP_CHANNELS.getGitBranch.channel,
			environmentInvocation(LOCAL_ENVIRONMENT, { cwd: "/example" }),
			window,
		),
	).toBe("injected-branch");
	expect(git).toHaveBeenCalledExactlyOnceWith({ cwd: "/example" });
	expect(BrowserWindow.getAllWindows()[0]).toBe(auxiliary);
	expect(BrowserWindow.getFocusedWindow()).toBe(auxiliary);
	const payload = {
		sessionId: "session",
		event: { type: "agent_end" as const, messages: [], willRetry: false },
	};
	sendToRenderer(IpcChannels.Event, payload);
	expect(window.webContents.send).toHaveBeenCalledWith(IpcChannels.Event, payload);
	const {
		setTaskNotificationNavigationReady,
		pickBackgroundImage,
		pickDirectory,
		saveFileDialog,
		exportUpdateDiagnostics,
	} = APP_CHANNELS;
	expect(() => invoke(setTaskNotificationNavigationReady.channel, { ready: true }, auxiliary)).toThrow();
	window.close();
	const target = { environment: LOCAL_ENVIRONMENT, sessionId: "session" };
	taskNotificationNavigation.click(target, () => true);
	expect(window.isVisible()).toBe(true);
	expect(window.focus).toHaveBeenCalledOnce();
	invoke(setTaskNotificationNavigationReady.channel, { ready: true }, window);
	expect(window.webContents.send).toHaveBeenCalledWith(IpcChannels.TaskNotificationClick, {
		target,
		queued: true,
	});
	await invoke(pickBackgroundImage.channel, undefined, window);
	await invoke(pickDirectory.channel, undefined, window);
	await invoke(saveFileDialog.channel, { defaultName: "example", content: "test" }, window);
	await invoke(exportUpdateDiagnostics.channel, undefined, window);
	for (const fn of [dialog.showOpenDialog, dialog.showSaveDialog]) {
		expect(fn).toHaveBeenCalledTimes(2);
		for (const [parent] of vi.mocked(fn).mock.calls) expect(parent).toBe(window);
	}
	expect(auxiliary?.webContents.send).not.toHaveBeenCalled();

	window.destroy();
	vi.mocked(dialog.showOpenDialog).mockClear();
	sendToRenderer(IpcChannels.Event, payload);
	await expect(invoke(pickDirectory.channel, undefined)).resolves.toBeNull();
	expect(dialog.showOpenDialog).not.toHaveBeenCalled();
	expect(auxiliary?.webContents.send).not.toHaveBeenCalled();
	const { createWindow } = await import("./window");
	const replacement = createWindow();
	sendToRenderer(IpcChannels.Event, payload);
	expect(replacement.webContents.send).toHaveBeenCalledExactlyOnceWith(IpcChannels.Event, payload);
});

it("leaves auxiliary chrome and position alone, and closing it preserves the hidden workbench", async () => {
	const { window, auxiliary } = await setup(true);
	const { applyChromeTheme } = await import("./window");
	const { saveUiState, saveUiStateSync } = await import("./ui-state");
	applyChromeTheme("dark");
	expect(window.setBackgroundColor).toHaveBeenCalledWith("#17171a");
	expect(window.setTitleBarOverlay).toHaveBeenCalledWith(expect.objectContaining({ color: "#17171a" }));
	expect(auxiliary?.setBackgroundColor).not.toHaveBeenCalled();
	expect(auxiliary?.setTitleBarOverlay).not.toHaveBeenCalled();
	auxiliary?.emit("move");
	auxiliary?.close();
	expect(saveUiState).not.toHaveBeenCalled();
	expect(saveUiStateSync).not.toHaveBeenCalled();
	window.emit("move");
	window.close();
	expect(saveUiStateSync).toHaveBeenCalledExactlyOnceWith({ windowBounds: window.getNormalBounds() });
	expect(window.isVisible()).toBe(false);
	expect(fake.quit).not.toHaveBeenCalled();
	action("Show main window");
	expect(window.isVisible()).toBe(true);
	expect(fake.windows).toHaveLength(2);
});

it("routes tray cancellation and confirmation only through the workbench with auxiliaries present", async () => {
	const { window, auxiliary } = await setup(true);
	const { registerAppIpc } = await import("./ipc/app");
	registerAppIpc({} as never, (await import("@percho/backend")).createExecutionHandlers({} as never));
	invoke(APP_CHANNELS.setQuitGuard.channel, { enabled: true }, window);
	window.close();
	action("Quit");
	const first = requestId(window);
	expect(first).toEqual(expect.any(String));
	expect(() => invoke(APP_CHANNELS.confirmQuit.channel, { requestId: first }, auxiliary)).toThrow(
		"Invalid quit confirmation source",
	);
	invoke(APP_CHANNELS.quitDialogShown.channel, { requestId: first }, window);
	invoke(APP_CHANNELS.cancelQuit.channel, { requestId: first }, window);
	expect(fake.quit).not.toHaveBeenCalled();
	expect(fake.cleanup).not.toHaveBeenCalled();
	window.close();
	expect(window.isDestroyed()).toBe(false);
	action("Quit");
	const second = requestId(window);
	expect(second).not.toBe(first);
	invoke(APP_CHANNELS.confirmQuit.channel, { requestId: first }, window);
	expect(fake.quit).not.toHaveBeenCalled();
	invoke(APP_CHANNELS.quitDialogShown.channel, { requestId: second }, window);
	invoke(APP_CHANNELS.confirmQuit.channel, { requestId: second }, window);
	expect(fake.quit).toHaveBeenCalledOnce();
	expect(fake.cleanup).toHaveBeenCalledOnce();
	expect(window.isDestroyed()).toBe(true);
	expect(auxiliary?.isDestroyed()).toBe(true);
	expect(auxiliary?.webContents.send).not.toHaveBeenCalled();
	expect(fake.trays[0].isDestroyed()).toBe(true);
});

it("still quits when the workbench actually closes on Linux with an auxiliary open", async () => {
	Object.defineProperty(process, "platform", { configurable: true, value: "linux" });
	const { window, auxiliary } = await setup(true);
	window.close();
	expect(fake.quit).toHaveBeenCalledOnce();
	expect(window.isDestroyed()).toBe(true);
	expect(auxiliary?.isDestroyed()).toBe(true);
});

it("keeps session and crash recovery hooks scoped to the current workbench", async () => {
	vi.useFakeTimers();
	try {
		const { window } = await setup();
		const { BrowserWindow } = await import("electron");
		const { registerSessionsIpc } = await import("./ipc/sessions");
		const { attachRendererWatchdog } = await import("./renderer-watchdog");
		const setViewedSubagent = vi.fn();
		const backend = { setViewedSubagent, getEventRates: () => new Map() } as never;
		registerSessionsIpc(backend, (await import("@percho/backend")).createExecutionHandlers(backend));
		attachRendererWatchdog(backend);
		const auxiliary = new BrowserWindow({ transparent: true });
		const crash = { reason: "crashed", exitCode: 1 };
		auxiliary.webContents.emit("did-start-loading");
		auxiliary.webContents.emit("render-process-gone", {}, crash);
		expect(setViewedSubagent).not.toHaveBeenCalled();
		expect(auxiliary.webContents.reload).not.toHaveBeenCalled();
		window.webContents.emit("render-process-gone", {}, crash);
		expect(setViewedSubagent).toHaveBeenCalledOnce();
		expect(window.webContents.reload).toHaveBeenCalledOnce();
	} finally {
		vi.useRealTimers();
	}
});

// Load the installed vendor module unchanged, substituting only Electron's native event source.
function makeSdk(native: EventEmitter, app: Electron.App, succeeds: boolean) {
	const require = createRequire(import.meta.url);
	const filename = require.resolve("electron-updater/out/BaseUpdater.js");
	const source = readFileSync(filename, "utf8");
	const module = { exports: {} as any };
	const vendorRequire = createRequire(filename);
	const wrapped = runInThisContext(
		`(function(exports, require, module, __filename, __dirname) {${source}\n})`,
		{ filename },
	);
	wrapped(
		module.exports,
		(id: string) => (id === "electron" ? { autoUpdater: native } : vendorRequire(id)),
		module,
		filename,
		dirname(filename),
	);
	const Base = module.exports.BaseUpdater;
	class Installer extends Base {
		// biome-ignore lint/complexity/noUselessConstructor: the VM-loaded vendor base has no static constructor signature.
		constructor(...args: unknown[]) {
			super(...args);
		}
		doInstall = vi.fn(() => succeeds);
	}
	const sdk = new Installer(undefined, {
		version: "1.0.0",
		isPackaged: true,
		quit: () => app.quit(),
		onQuit: () => {},
	});
	// Third-party downloaded artifact fixture: no network or real installer is used.
	sdk.downloadedUpdateHelper = {
		file: join(fake.dir, "installer.exe"),
		downloadedFileInfo: { isAdminRightsRequired: false },
	};
	return sdk;
}
it.each([
	[true, false],
	[true, true],
	[false, false],
])(
	"real BaseUpdater success=%s with hidden=%s controls the product window handoff",
	async (success, hidden) => {
		const { window, app } = await setup();
		const electron = await import("electron");
		fake.sdk = makeSdk(electron.autoUpdater, app, success);
		const updater = await import("./updater");
		await updater.initUpdater();
		if (hidden) window.close();
		const nativeEvent = vi.fn();
		electron.autoUpdater.on("before-quit-for-update", nativeEvent);
		updater.installUpdate();
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(fake.sdk.doInstall).toHaveBeenCalledOnce();
		if (success) {
			expect(nativeEvent).toHaveBeenCalledOnce();
			expect(fake.quit).toHaveBeenCalledOnce();
			expect(window.isDestroyed()).toBe(true);
			expect(window.hide).toHaveBeenCalledTimes(hidden ? 1 : 0);
			expect(fake.cleanup).toHaveBeenCalledOnce();
		} else {
			expect(nativeEvent).not.toHaveBeenCalled();
			expect(fake.quit).not.toHaveBeenCalled();
			expect(fake.cleanup).not.toHaveBeenCalled();
			window.close();
			expect(window.isDestroyed()).toBe(false);
			expect(window.hide).toHaveBeenCalledOnce();
			action("Show main window");
			expect(window.show).toHaveBeenCalledTimes(2);
		}
	},
);

it("an IPC confirmation without a live request cannot quit the application", async () => {
	const { window } = await setup();
	const { registerAppIpc } = await import("./ipc/app");
	registerAppIpc({} as never, (await import("@percho/backend")).createExecutionHandlers({} as never));
	expect(() => invoke(APP_CHANNELS.confirmQuit.channel, {}, window)).toThrow(
		"Invalid execution request arguments",
	);
	expect(fake.quit).not.toHaveBeenCalled();
	expect(window.isDestroyed()).toBe(false);
});

it("restricts dictation to an authorized workbench main frame requesting audio alone", async () => {
	const service = await import("./dictation/service");
	const { installMediaPermissions } = await import("./window");
	const { window, auxiliary } = await setup(true);
	const canCapture = vi.spyOn(service, "canCaptureAudio").mockReturnValue(false);
	const check = vi.fn(),
		request = vi.fn();
	installMediaPermissions({
		setPermissionCheckHandler: check,
		setPermissionRequestHandler: request,
	} as unknown as Electron.Session);
	const checkAudio = (mediaType: string, isMainFrame = true) =>
		check.mock.calls[0]?.[0](window.webContents, "media", "", { mediaType, isMainFrame });
	const ask = (
		mediaTypes: string[],
		isMainFrame = true,
		owner = window.webContents,
		permission = "media",
	) => {
		const respond = vi.fn();
		request.mock.calls[0]?.[0](owner, permission, respond, { mediaTypes, isMainFrame });
		return respond.mock.calls[0]?.[0];
	};
	expect(checkAudio("audio")).toBe(false);
	expect(ask(["audio"])).toBe(false);
	canCapture.mockImplementation((owner) => owner === window.webContents);
	expect(ask(["audio"])).toBe(true);
	expect(checkAudio("audio")).toBe(true);
	expect(checkAudio("video")).toBe(false);
	expect(ask(["audio", "video"])).toBe(false);
	expect(ask(["audio"], false)).toBe(false);
	expect(ask(["audio"], true, auxiliary?.webContents)).toBe(false);
	expect(ask([], true, window.webContents, "display-capture")).toBe(false);
	canCapture.mockRestore();
});
