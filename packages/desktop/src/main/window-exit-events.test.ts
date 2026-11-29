import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const fake = vi.hoisted(() => ({
	dir: "",
	updater: {
		on: vi.fn(),
		quitAndInstall: vi.fn(),
		autoInstallOnAppQuit: true,
		autoDownload: true,
		autoRunAppAfterInstall: true,
		logger: null as unknown,
	},
	quit: vi.fn(),
	handlers: new Map<string, (...args: any[]) => void>(),
}));
vi.mock("node:module", () => ({ createRequire: () => () => ({ autoUpdater: fake.updater }) }));
vi.mock("./app-identity", () => ({
	supportsUpdates: true,
	appIdentity: { name: "Percho" },
	releaseChannel: "stable",
}));
vi.mock("./composer-edit-menu", () => ({ attachComposerEditMenu: vi.fn() }));
vi.mock("./task-notifications", () => ({ taskNotificationNavigation: { setReady: vi.fn() } }));
vi.mock("./ui-state", () => ({ saveUiState: vi.fn(), saveUiStateSync: vi.fn() }));
vi.mock("electron", async () => {
	const { EventEmitter } = await import("node:events");
	const app = Object.assign(new EventEmitter(), {
		getPath: () => fake.dir,
		getVersion: () => "1.0.0",
		getLocale: () => "en",
		isPackaged: true,
		quit: () => {
			fake.quit();
			app.emit("before-quit");
		},
	});
	class BrowserWindow extends EventEmitter {
		visible = false;
		destroyed = false;
		webContents = Object.assign(new EventEmitter(), {
			send: vi.fn(),
			isDestroyed: () => false,
			setWindowOpenHandler: vi.fn(),
			setZoomFactor: vi.fn(),
			setVisualZoomLevelLimits: vi.fn().mockResolvedValue(undefined),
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
	}
	class Tray extends EventEmitter {
		destroyed = false;
		setToolTip() {}
		setContextMenu() {}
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
		Menu: { buildFromTemplate: () => ({}), getApplicationMenu: () => null },
		nativeImage: { createFromPath: () => ({ isEmpty: () => false }) },
		nativeTheme: {},
		shell: {},
	};
});
const platform = Object.getOwnPropertyDescriptor(process, "platform");
const resources = Object.getOwnPropertyDescriptor(process, "resourcesPath");
beforeEach(() => {
	vi.resetModules();
	vi.clearAllMocks();
	fake.handlers.clear();
	fake.updater.on.mockImplementation((event: string, handler: (...args: any[]) => void) =>
		fake.handlers.set(event, handler),
	);
	fake.updater.quitAndInstall.mockReset();
	Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
	const root = join(process.cwd(), "../../.local/tmp/windows-close-to-tray/03-tests");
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
async function setup(preparing = false) {
	const { createWindow } = await import("./window");
	const { windowLifecycle } = await import("./window-lifecycle");
	const updater = await import("./updater");
	const electron = await import("electron");
	const onClose = vi.fn();
	const window = createWindow("light", null, { isPreparing: () => preparing, onClose });
	window.emit("ready-to-show");
	windowLifecycle.start();
	windowLifecycle.setQuitGuard(true);
	await updater.initUpdater();
	return { window, lifecycle: windowLifecycle, updater, electron, onClose };
}
it.each([false, true])(
	"successful updater handoff exits from hidden=%s before app before-quit",
	async (hidden) => {
		const { window, lifecycle, updater, electron } = await setup();
		if (hidden) window.close();
		fake.updater.quitAndInstall.mockImplementation(() => {
			electron.autoUpdater.emit("before-quit-for-update");
			window.close();
			electron.app.quit();
		});
		updater.installUpdate();
		expect(window.isDestroyed()).toBe(true);
		expect(lifecycle.showMainWindow()).toBe(false);
		expect(fake.quit).toHaveBeenCalledOnce();
	},
);
it("a downloaded update is not installed or quit when the window is hidden", async () => {
	const { window, lifecycle } = await setup();
	fake.handlers.get("update-downloaded")?.({ version: "1.1.0" });
	window.close();
	expect(window.isDestroyed()).toBe(false);
	expect(window.hide).toHaveBeenCalledOnce();
	expect(fake.quit).not.toHaveBeenCalled();
	expect(fake.updater.quitAndInstall).not.toHaveBeenCalled();
	expect(fake.updater.autoInstallOnAppQuit).toBe(true);
	expect(lifecycle.showMainWindow()).toBe(true);
});
it("failed or throwing install leaves normal hide and restore intact", async () => {
	const { window, lifecycle, updater } = await setup();
	fake.updater.quitAndInstall
		.mockImplementationOnce(() => {})
		.mockImplementationOnce(() => {
			throw new Error("failed");
		});
	updater.installUpdate();
	expect(() => updater.installUpdate()).toThrow("failed");
	window.close();
	expect(window.isDestroyed()).toBe(false);
	expect(window.hide).toHaveBeenCalledOnce();
	expect(lifecycle.showMainWindow()).toBe(true);
	expect(fake.quit).not.toHaveBeenCalled();
});
it("query alone does not block or terminate; actual session-end permits close during preparation", async () => {
	const { window, lifecycle, onClose } = await setup(true);
	const query = { preventDefault: vi.fn() };
	window.emit("query-session-end", query);
	expect(query.preventDefault).not.toHaveBeenCalled();
	window.close();
	expect(onClose).toHaveBeenCalledOnce();
	expect(lifecycle.isQuitting).toBe(false);
	window.emit("session-end", { preventDefault: vi.fn() });
	window.close();
	expect(window.isDestroyed()).toBe(true);
	expect(onClose).toHaveBeenCalledOnce();
	expect(lifecycle.showMainWindow()).toBe(false);
	expect(fake.quit).not.toHaveBeenCalled();
});
it("cancelled session query preserves ordinary tray close", async () => {
	const { window, lifecycle } = await setup();
	const query = { preventDefault: vi.fn() };
	window.emit("query-session-end", query);
	window.close();
	expect(query.preventDefault).not.toHaveBeenCalled();
	expect(window.hide).toHaveBeenCalledOnce();
	expect(lifecycle.showMainWindow()).toBe(true);
	expect(fake.quit).not.toHaveBeenCalled();
});
