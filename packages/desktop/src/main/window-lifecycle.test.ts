import type { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const native = vi.hoisted(() => ({
	windows: [] as Electron.BrowserWindow[],
	trays: [] as Array<EventEmitter & { menu: Electron.MenuItemConstructorOptions[]; isDestroyed(): boolean }>,
	templates: [] as Electron.MenuItemConstructorOptions[][],
	quit: vi.fn(),
	imageEmpty: false,
	trayFails: false,
	packaged: false,
	userData: "",
	locale: "en",
}));
vi.mock("electron", async () => {
	const { EventEmitter } = await import("node:events");
	const app = Object.assign(new EventEmitter(), {
		isPackaged: false,
		getLocale: () => native.locale,
		getPath: () => native.userData,
		getName: () => "Percho Dev",
		quit: () => {
			native.quit();
			app.emit("before-quit");
			for (const w of native.windows) if (!w.isDestroyed()) w.close();
			if (native.windows.every((w) => w.isDestroyed())) app.emit("quit");
		},
	});
	Object.defineProperty(app, "isPackaged", { get: () => native.packaged });
	class BrowserWindow extends EventEmitter {
		visible = false;
		minimized = false;
		destroyed = false;
		webContents = Object.assign(new EventEmitter(), {
			send: vi.fn(),
			executeJavaScript: vi.fn().mockResolvedValue(undefined),
			isDestroyed: () => this.destroyed,
			mainFrame: {},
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
		restore = vi.fn(() => {
			this.minimized = false;
		});
		loadURL = vi.fn();
		loadFile = vi.fn();
		setBounds = vi.fn();
		constructor(public options: Electron.BrowserWindowConstructorOptions) {
			super();
			native.windows.push(this as unknown as Electron.BrowserWindow);
		}
		isDestroyed() {
			return this.destroyed;
		}
		isMinimized() {
			return this.minimized;
		}
		isVisible() {
			return this.visible;
		}
		isFocused() {
			return this.visible && !this.minimized;
		}
		getBounds() {
			return { x: 40, y: 60, width: 1000, height: 700 };
		}
		getNormalBounds() {
			return this.getBounds();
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
		static getAllWindows() {
			return native.windows.filter((w) => !w.isDestroyed());
		}
	}
	class Tray extends EventEmitter {
		destroyed = false;
		menu: Electron.MenuItemConstructorOptions[] = [];
		setToolTip = vi.fn();
		setContextMenu = vi.fn((menu: { template: Electron.MenuItemConstructorOptions[] }) => {
			this.menu = menu.template;
		});
		constructor(public image: unknown) {
			super();
			if (native.trayFails) throw new Error("native tray failed");
			native.trays.push(this);
		}
		isDestroyed() {
			return this.destroyed;
		}
		destroy() {
			this.destroyed = true;
			this.removeAllListeners();
		}
	}
	return {
		app,
		BrowserWindow,
		Tray,
		Menu: {
			getApplicationMenu: () => null,
			buildFromTemplate: (template: Electron.MenuItemConstructorOptions[]) => {
				native.templates.push(template);
				return { template };
			},
		},
		nativeImage: {
			createFromPath: vi.fn(() => ({
				isEmpty: () => native.imageEmpty,
				resize() {
					return this;
				},
			})),
		},
		nativeTheme: { shouldUseDarkColors: false },
		shell: { openExternal: vi.fn() },
		Notification: { isSupported: () => false },
	};
});
const platform = Object.getOwnPropertyDescriptor(process, "platform");
const resources = Object.getOwnPropertyDescriptor(process, "resourcesPath");
let directory = "";
beforeEach(() => {
	vi.resetModules();
	vi.useFakeTimers();
	native.windows = [];
	native.trays = [];
	native.templates = [];
	native.quit.mockClear();
	native.imageEmpty = false;
	native.trayFails = false;
	native.packaged = false;
	native.locale = "en";
	mkdirSync(join(process.cwd(), "../../.local/tmp/windows-close-to-tray/tests"), { recursive: true });
	directory = mkdtempSync(join(process.cwd(), "../../.local/tmp/windows-close-to-tray/tests/window-"));
	native.userData = directory;
	Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
});
afterEach(() => {
	if (platform) Object.defineProperty(process, "platform", platform);
	if (resources) Object.defineProperty(process, "resourcesPath", resources);
	else Reflect.deleteProperty(process, "resourcesPath");
	vi.clearAllTimers();
	vi.useRealTimers();
	rmSync(directory, { recursive: true, force: true });
});
async function workbench() {
	const { createWindow } = await import("./window");
	const { windowLifecycle } = await import("./window-lifecycle");
	const window = createWindow();
	window.emit("ready-to-show");
	windowLifecycle.start();
	return { window, lifecycle: windowLifecycle };
}
function action(label: string) {
	const item = native.trays[0]?.menu.find(
		(entry: Electron.MenuItemConstructorOptions) => entry.label === label,
	);
	if (!item?.click) throw new Error(`Missing native action: ${label}`);
	(item.click as () => void)();
}

it("closes the Windows workbench into its tray and restores the same window without navigation", async () => {
	const { window } = await workbench();
	window.close();
	expect(window.isDestroyed()).toBe(false);
	expect(window.isVisible()).toBe(false);
	expect(native.quit).not.toHaveBeenCalled();
	expect(window.webContents.send).not.toHaveBeenCalled();
	action("Show main window");
	expect(window.isVisible()).toBe(true);
	expect(window.focus).toHaveBeenCalled();
	expect(native.windows).toHaveLength(1);
	expect(native.trays).toHaveLength(1);
	expect(window.loadFile).toHaveBeenCalledTimes(1);
	expect(window.loadURL).not.toHaveBeenCalled();
});

function requestId(window: Electron.BrowserWindow): string {
	const payload = vi
		.mocked(window.webContents.send)
		.mock.calls.filter((call) => call[0] === "app:quit-requested")
		.at(-1)?.[1] as { requestId: string | null } | undefined;
	if (!payload?.requestId) throw new Error("Expected a quit confirmation request");
	return payload.requestId;
}
it("tray exit reveals the confirmation, cancellation preserves work, and confirmation really exits", async () => {
	const { window, lifecycle } = await workbench();
	lifecycle.setQuitGuard(true);
	window.close();
	action("Quit");
	expect(window.isVisible()).toBe(true);
	const first = requestId(window);
	lifecycle.ackQuitDialog(first);
	lifecycle.cancelQuit(first);
	expect(native.quit).not.toHaveBeenCalled();
	window.close();
	action("Quit");
	const second = requestId(window);
	expect(second).not.toBe(first);
	lifecycle.ackQuitDialog(second);
	lifecycle.confirmQuit(second);
	expect(native.quit).toHaveBeenCalledOnce();
	expect(window.isDestroyed()).toBe(true);
	expect(native.trays[0]?.isDestroyed()).toBe(true);
});
it("reuses one branded tray, handles a minimized window and updates the existing language", async () => {
	const { window, lifecycle } = await workbench();
	lifecycle.start();
	expect(native.trays).toHaveLength(1);
	expect(native.trays[0]?.listenerCount("click")).toBe(1);
	(native.windows[0] as unknown as { minimized: boolean }).minimized = true;
	native.trays[0]?.emit("click");
	expect(window.isMinimized()).toBe(false);
	expect(window.isVisible()).toBe(true);
	lifecycle.setLanguage("zh");
	expect(native.trays[0]?.menu.map((item) => item.label)).toEqual(["显示主窗口", "退出"]);
	action("显示主窗口");
	expect(native.windows).toHaveLength(1);
});
it("keeps the startup preparation close handler in control before tray startup", async () => {
	const { createWindow } = await import("./window");
	const onClose = vi.fn();
	const window = createWindow("light", null, { isPreparing: () => true, onClose });
	window.emit("ready-to-show");
	window.close();
	expect(onClose).toHaveBeenCalledOnce();
	expect(window.isVisible()).toBe(true);
	expect(window.isDestroyed()).toBe(false);
	expect(native.trays).toHaveLength(0);
	expect(native.quit).not.toHaveBeenCalled();
});

it.each(["constructor", "empty image"])(
	"keeps the window reachable and preserves close fallback after %s failure",
	async (failure) => {
		if (failure === "constructor") native.trayFails = true;
		else native.imageEmpty = true;
		const { window, lifecycle } = await workbench();
		lifecycle.setQuitGuard(true);
		expect(window.isVisible()).toBe(true);
		window.close();
		expect(window.isVisible()).toBe(true);
		expect(window.isDestroyed()).toBe(false);
		const id = requestId(window);
		lifecycle.confirmQuit(id);
		expect(native.quit).toHaveBeenCalledOnce();
	},
);

it("exits without a guard and ignores retained tray callbacks after exit", async () => {
	const { window, lifecycle } = await workbench();
	const tray = native.trays[0];
	const show = tray?.menu[0]?.click as () => void;
	const quit = tray?.menu[1]?.click as () => void;
	quit();
	show();
	quit();
	lifecycle.start();
	expect(native.quit).toHaveBeenCalledOnce();
	expect(window.isDestroyed()).toBe(true);
	expect(native.trays).toHaveLength(1);
});

it("invalidates old requests on cancel, ordinary close, and renderer loading", async () => {
	const { window, lifecycle } = await workbench();
	lifecycle.setQuitGuard(true);
	action("Quit");
	const first = requestId(window);
	lifecycle.cancelQuit(first);
	action("Quit");
	const second = requestId(window);
	lifecycle.confirmQuit(first);
	lifecycle.ackQuitDialog(first);
	window.close();
	vi.advanceTimersByTime(2000);
	expect(native.quit).not.toHaveBeenCalled();
	lifecycle.confirmQuit(second);
	action("Quit");
	const third = requestId(window);
	window.webContents.emit("did-start-loading");
	lifecycle.setQuitGuard(true);
	const replacement = requestId(window);
	expect(replacement).not.toBe(third);
	lifecycle.ackQuitDialog(replacement);
	lifecycle.confirmQuit(third);
	vi.advanceTimersByTime(2000);
	expect(native.quit).not.toHaveBeenCalled();
	lifecycle.cancelQuit(replacement);
});

it("does not reset the timer after acknowledgement, but exits when the renderer becomes unresponsive", async () => {
	const { window, lifecycle } = await workbench();
	lifecycle.setQuitGuard(true);
	action("Quit");
	const id = requestId(window);
	lifecycle.ackQuitDialog(id);
	action("Quit");
	await vi.advanceTimersByTimeAsync(3000);
	expect(native.quit).not.toHaveBeenCalled();
	window.emit("unresponsive");
	action("Quit");
	vi.advanceTimersByTime(2000);
	expect(native.quit).toHaveBeenCalledOnce();
});

it("exits after a renderer crash even after the confirmation was acknowledged", async () => {
	const { window, lifecycle } = await workbench();
	lifecycle.setQuitGuard(true);
	action("Quit");
	lifecycle.ackQuitDialog(requestId(window));
	window.webContents.emit("render-process-gone", {} as Electron.Event, { reason: "crashed", exitCode: 1 });
	action("Quit");
	vi.advanceTimersByTime(2000);
	expect(native.quit).toHaveBeenCalledOnce();
});

it("does not turn a cancelled or closed request into an exit when the renderer becomes unresponsive", async () => {
	const { window, lifecycle } = await workbench();
	lifecycle.setQuitGuard(true);
	action("Quit");
	lifecycle.ackQuitDialog(requestId(window));
	window.close();
	window.emit("unresponsive");
	vi.advanceTimersByTime(3000);
	expect(native.quit).not.toHaveBeenCalled();
	window.emit("responsive");
	action("Quit");
	lifecycle.ackQuitDialog(requestId(window));
	vi.advanceTimersByTime(3000);
	expect(native.quit).not.toHaveBeenCalled();
});

it("still hides and invalidates the request when dismissing it cannot be sent", async () => {
	const { window, lifecycle } = await workbench();
	lifecycle.setQuitGuard(true);
	action("Quit");
	const id = requestId(window);
	vi.mocked(window.webContents.send).mockImplementationOnce(() => {
		throw new Error("send failed");
	});
	expect(() => window.close()).not.toThrow();
	lifecycle.confirmQuit(id);
	vi.advanceTimersByTime(3000);
	expect(window.isVisible()).toBe(false);
	expect(native.quit).not.toHaveBeenCalled();
});

it.each(["show", "send"])("does not hang if native %s fails during explicit exit", async (method) => {
	const { window, lifecycle } = await workbench();
	lifecycle.setQuitGuard(true);
	if (method === "show")
		vi.mocked(window.show).mockImplementationOnce(() => {
			throw new Error("show failed");
		});
	else
		vi.mocked(window.webContents.send).mockImplementationOnce(() => {
			throw new Error("send failed");
		});
	expect(() => action("Quit")).not.toThrow();
	vi.advanceTimersByTime(2000);
	expect(native.quit).toHaveBeenCalledOnce();
});

it("uses the no-ack timeout only for a current explicit exit", async () => {
	const { window, lifecycle } = await workbench();
	lifecycle.setQuitGuard(true);
	window.close();
	vi.advanceTimersByTime(2000);
	expect(native.quit).not.toHaveBeenCalled();
	action("Quit");
	vi.advanceTimersByTime(1500);
	expect(native.quit).toHaveBeenCalledOnce();
});

it.each(["darwin", "linux"])("keeps %s window close semantics without creating a tray", async (platform) => {
	Object.defineProperty(process, "platform", { configurable: true, value: platform });
	const { window } = await workbench();
	window.close();
	expect(native.trays).toHaveLength(0);
	expect(window.isDestroyed()).toBe(platform === "linux");
	if (platform === "darwin") expect(window.isVisible()).toBe(false);
});

it("an acknowledged dialog cannot trap tray exit when the renderer stops responding without a native signal", async () => {
	const { window, lifecycle } = await workbench();
	lifecycle.setQuitGuard(true);
	action("Quit");
	lifecycle.ackQuitDialog(requestId(window));
	vi.mocked(window.webContents.executeJavaScript).mockImplementation(() => new Promise(() => {}));
	action("Quit");
	await vi.advanceTimersByTimeAsync(1600);
	expect(native.quit).toHaveBeenCalledOnce();
});

it("ordinary close withdraws an in-flight renderer probe and stale replies cannot terminate later work", async () => {
	const { window, lifecycle } = await workbench();
	lifecycle.setQuitGuard(true);
	action("Quit");
	const first = requestId(window);
	lifecycle.ackQuitDialog(first);
	let reject!: (reason: Error) => void;
	vi.mocked(window.webContents.executeJavaScript).mockImplementationOnce(
		() =>
			new Promise((_resolve, fail) => {
				reject = fail;
			}),
	);
	action("Quit");
	lifecycle.ackQuitDialog(first);
	window.close();
	reject(new Error("late renderer reply"));
	await vi.advanceTimersByTimeAsync(2000);
	expect(native.quit).not.toHaveBeenCalled();
	action("Quit");
	const second = requestId(window);
	lifecycle.cancelQuit(first);
	lifecycle.ackQuitDialog(second);
	await vi.advanceTimersByTimeAsync(2000);
	expect(native.quit).not.toHaveBeenCalled();
	lifecycle.confirmQuit(second);
	expect(native.quit).toHaveBeenCalledOnce();
});

it("a later page-ready signal does not reopen a workbench hidden by its user", async () => {
	const { window } = await workbench();
	window.close();
	window.emit("ready-to-show");
	expect(window.isVisible()).toBe(false);
	expect(window.isDestroyed()).toBe(false);
});

it.each([false, true])(
	"reload cannot discard an explicit exit waiting for a dialog (previously shown: %s)",
	async (shown) => {
		const { window, lifecycle } = await workbench();
		lifecycle.setQuitGuard(true);
		action("Quit");
		const old = requestId(window);
		if (shown) lifecycle.ackQuitDialog(old);
		window.webContents.emit("did-start-loading");
		lifecycle.ackQuitDialog(old);
		lifecycle.cancelQuit(old);
		await vi.advanceTimersByTimeAsync(1600);
		expect(native.quit).toHaveBeenCalledOnce();
	},
);

it("loads packaged tray icons from their explicit application resources instead of the development build folder", async () => {
	const { createWindow } = await import("./window");
	const { windowLifecycle } = await import("./window-lifecycle");
	const { nativeImage } = await import("electron");
	native.packaged = true;
	Object.defineProperty(process, "resourcesPath", {
		configurable: true,
		value: join(directory, "resources"),
	});
	const window = createWindow();
	window.emit("ready-to-show");
	windowLifecycle.start();
	expect(nativeImage.createFromPath).toHaveBeenLastCalledWith(
		join(directory, "resources", "desktop-icons", "icon-dev.png"),
	);
	expect(native.trays).toHaveLength(1);
});
