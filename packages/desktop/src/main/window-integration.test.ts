import type { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { runInThisContext } from "node:vm";
import { APP_CHANNELS, IpcChannels } from "@percho/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const fake = vi.hoisted(() => ({
	dir: "",
	sdk: null as any,
	handlers: new Map<string, (...args: any[]) => any>(),
	windows: [] as any[],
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
vi.mock("./task-notifications", () => ({
	taskNotificationNavigation: { setReady: vi.fn() },
	setTaskNotificationNavigationReady: vi.fn(),
}));
vi.mock("./ui-state", () => ({ loadUiState: vi.fn(), saveUiState: vi.fn(), saveUiStateSync: vi.fn() }));
vi.mock("./environment-router", () => ({ environmentRouter: { registerLocal: vi.fn(), invoke: vi.fn() } }));
vi.mock("electron", async () => {
	const { EventEmitter } = await import("node:events");
	const app = Object.assign(new EventEmitter(), {
		getPath: () => fake.dir,
		getVersion: () => "1.0.0",
		getLocale: () => "en",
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
		focus = vi.fn();
		loadFile = vi.fn();
		loadURL = vi.fn();
		constructor() {
			super();
			fake.windows.push(this);
		}
		isDestroyed() {
			return this.destroyed;
		}
		isMinimized() {
			return false;
		}
		close() {
			let prevented = false;
			this.emit("close", {
				preventDefault: () => {
					prevented = true;
				},
			});
			if (!prevented) {
				this.destroyed = true;
				this.emit("closed");
			}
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
		dialog: {},
	};
});
const platform = Object.getOwnPropertyDescriptor(process, "platform");
const resources = Object.getOwnPropertyDescriptor(process, "resourcesPath");
beforeEach(() => {
	vi.resetModules();
	vi.clearAllMocks();
	fake.handlers.clear();
	fake.windows = [];
	fake.trays = [];
	Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
	const root = join(process.cwd(), "../../.local/tmp/windows-close-to-tray/integration");
	mkdirSync(root, { recursive: true });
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

async function setup() {
	const { createWindow } = await import("./window");
	const { windowLifecycle } = await import("./window-lifecycle");
	const { app, autoUpdater } = await import("electron");
	app.removeAllListeners();
	autoUpdater.removeAllListeners();
	app.on("quit", fake.cleanup);
	const window = createWindow();
	window.emit("ready-to-show");
	windowLifecycle.start();
	return { window, app };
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
function invoke(channel: string, args: unknown) {
	const handler = fake.handlers.get(channel);
	if (!handler) throw new Error(`Missing ${channel}`);
	return handler({}, args);
}

it("routes tray cancellation and confirmation through registered shared IPC handlers", async () => {
	const { window } = await setup();
	const { registerAppIpc } = await import("./ipc/app");
	registerAppIpc({} as never);
	invoke(APP_CHANNELS.setQuitGuard.channel, { enabled: true });
	window.close();
	action("Quit");
	const first = requestId(window);
	invoke(APP_CHANNELS.quitDialogShown.channel, { requestId: first });
	invoke(APP_CHANNELS.cancelQuit.channel, { requestId: first });
	expect(fake.quit).not.toHaveBeenCalled();
	expect(fake.cleanup).not.toHaveBeenCalled();
	window.close();
	expect(window.isDestroyed()).toBe(false);
	action("Quit");
	const second = requestId(window);
	expect(second).not.toBe(first);
	invoke(APP_CHANNELS.confirmQuit.channel, { requestId: first });
	expect(fake.quit).not.toHaveBeenCalled();
	invoke(APP_CHANNELS.quitDialogShown.channel, { requestId: second });
	invoke(APP_CHANNELS.confirmQuit.channel, { requestId: second });
	expect(fake.quit).toHaveBeenCalledOnce();
	expect(fake.cleanup).toHaveBeenCalledOnce();
	expect(window.isDestroyed()).toBe(true);
	expect(fake.trays[0].isDestroyed()).toBe(true);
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
	registerAppIpc({} as never);
	expect(() => invoke(APP_CHANNELS.confirmQuit.channel, {})).toThrow("Invalid execution request arguments");
	expect(fake.quit).not.toHaveBeenCalled();
	expect(window.isDestroyed()).toBe(false);
});
