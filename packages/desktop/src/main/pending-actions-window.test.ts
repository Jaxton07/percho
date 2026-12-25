import type { PendingActionsWindowCommand } from "@percho/shared";
import { app, BrowserWindow, type IpcMainInvokeEvent, screen } from "electron";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { type PendingActionsPlacement, savePendingActionsPlacement } from "./pending-actions-placement";
import { pendingActionsPopup, pendingActionsWindowCommand } from "./pending-actions-window";
import { windowLifecycle } from "./window-lifecycle";
import { registerWorkbenchWindow } from "./workbench-window";

const native = vi.hoisted(() => ({
	windows: [] as FakeWindow[],
	workArea: { x: -1200, y: 40, width: 1200, height: 800 },
	secondary: undefined as Pick<Electron.Display, "id" | "workArea"> | undefined,
	stored: undefined as PendingActionsPlacement | undefined,
	cursor: { x: -800, y: 300 },
	ozone: "",
	boundsOnShow: undefined as Electron.Rectangle | undefined,
}));
vi.mock("electron", async () => {
	const { EventEmitter } = await import("node:events");
	return {
		app: Object.assign(new EventEmitter(), { commandLine: { getSwitchValue: () => native.ozone } }),
		screen: Object.assign(new EventEmitter(), {
			getDisplayMatching: vi.fn(() => ({ id: 1, workArea: native.workArea })),
			getAllDisplays: vi.fn(() => [
				{ id: 1, workArea: native.workArea },
				...(native.secondary ? [native.secondary] : []),
			]),
			getDisplayNearestPoint: vi.fn(({ x }: Electron.Point) =>
				native.secondary && x >= native.secondary.workArea.x
					? native.secondary
					: { id: 1, workArea: native.workArea },
			),
			getCursorScreenPoint: vi.fn(() => native.cursor),
		}),
		BrowserWindow: class extends EventEmitter {
			visible: boolean;
			focused = true;
			minimized = false;
			destroyed = false;
			bounds: Electron.Rectangle;
			constructor(readonly options: Electron.BrowserWindowConstructorOptions = {}) {
				super();
				this.visible = options.show ?? true;
				this.bounds = {
					x: options.x ?? 0,
					y: options.y ?? 0,
					width: options.width ?? 400,
					height: options.height ?? 300,
				};
				native.windows.push(this as unknown as FakeWindow);
			}
			webContents = Object.assign(new EventEmitter(), {
				mainFrame: { isDestroyed: () => this.destroyed },
				isDestroyed: () => this.destroyed,
				setWindowOpenHandler: vi.fn(),
			});
			getBounds = () => this.bounds;
			getContentBounds = () => this.bounds;
			setContentBounds = vi.fn((bounds: Electron.Rectangle) => {
				this.bounds = bounds;
			});
			setIgnoreMouseEvents = vi.fn();
			isDestroyed = () => this.destroyed;
			isFocused = () => this.focused;
			isVisible = () => this.visible;
			isMinimized = () => this.minimized;
			show = vi.fn();
			focus = vi.fn();
			showInactive = vi.fn(() => {
				this.visible = true;
				if (native.boundsOnShow) this.bounds = native.boundsOnShow;
				this.emit("show");
			});
			hide = vi.fn(() => {
				this.visible = false;
				this.emit("hide");
			});
			destroy = vi.fn(() => {
				this.destroyed = true;
				this.webContents.emit("destroyed");
				this.emit("closed");
			});
		},
	};
});
vi.mock("./pending-actions-placement", async (importOriginal) => ({
	...(await importOriginal<typeof import("./pending-actions-placement")>()),
	loadPendingActionsPlacement: () => native.stored,
	savePendingActionsPlacement: vi.fn((placement: PendingActionsPlacement) => {
		native.stored = placement;
	}),
}));
vi.mock("./window-lifecycle", () => ({
	windowLifecycle: { isQuitting: false, showMainWindow: vi.fn(() => true) },
}));

type FakeWindow = BrowserWindow & {
	options: Electron.BrowserWindowConstructorOptions;
	focused: boolean;
	minimized: boolean;
	visible: boolean;
};
let owner: FakeWindow;
const hostPlatform = Object.getOwnPropertyDescriptor(process, "platform");
function setPlatform(platform: NodeJS.Platform) {
	Object.defineProperty(process, "platform", { configurable: true, value: platform });
}
beforeEach(() => {
	vi.clearAllMocks();
	setPlatform("win32");
	native.workArea = { x: -1200, y: 40, width: 1200, height: 800 };
	native.cursor = { x: -800, y: 300 };
	native.secondary = undefined;
	native.stored = undefined;
	native.ozone = "";
	native.boundsOnShow = undefined;
	owner = new BrowserWindow() as FakeWindow;
	registerWorkbenchWindow(owner);
});
afterEach(() => {
	for (const win of native.windows) if (!win.isDestroyed()) win.destroy();
	native.windows.length = 0;
	if (hostPlatform) Object.defineProperty(process, "platform", hostPlatform);
	vi.unstubAllEnvs();
	vi.useRealTimers();
});

function eventFrom(win: FakeWindow, senderFrame: unknown = win.webContents.mainFrame) {
	return { sender: win.webContents, senderFrame } as IpcMainInvokeEvent;
}
function command(value: PendingActionsWindowCommand) {
	return pendingActionsWindowCommand(value, eventFrom(owner));
}
function prepare(): string {
	const token = command({ kind: "prepare" });
	if (typeof token !== "string") throw new Error("Expected a popup token");
	return token;
}
function open(token = prepare()) {
	const response = pendingActionsPopup(owner, "about:blank", token);
	expect(response?.action).toBe("allow");
	response?.createWindow?.({ webPreferences: { preload: "/must-not-inherit.cjs" } });
	const win = native.windows.at(-1) as FakeWindow;
	return { token, win };
}
function layout(token: string, width = 360, height = 60) {
	return command({ kind: "layout", token, width, height });
}

it("trusts only the workbench main frame and opens one blank, unprivileged popup per token", () => {
	const other = new BrowserWindow() as FakeWindow;
	for (const event of [undefined, eventFrom(other), eventFrom(owner, {}), eventFrom(owner, null)]) {
		expect(() => pendingActionsWindowCommand({ kind: "prepare" }, event)).toThrow(
			"Invalid pending actions window source",
		);
	}
	const token = prepare();
	expect(pendingActionsPopup(other, "about:blank", token)).toBeUndefined();
	expect(pendingActionsPopup(owner, "https://example.com", token)).toEqual({ action: "deny" });
	const { win } = open(token);
	expect(pendingActionsPopup(owner, "about:blank", token)).toEqual({ action: "deny" });
	expect(win.options).toMatchObject({
		show: false,
		transparent: true,
		frame: false,
		alwaysOnTop: true,
		skipTaskbar: true,
		resizable: false,
		acceptFirstMouse: true,
		focusable: true,
		webPreferences: {
			preload: undefined,
			sandbox: true,
			nodeIntegration: false,
			contextIsolation: true,
			webviewTag: false,
		},
	});
	const nested = vi.mocked(win.webContents.setWindowOpenHandler).mock.calls[0]?.[0];
	expect(nested?.({ url: "https://example.com" } as Electron.HandlerDetails)).toEqual({ action: "deny" });
	for (const name of ["will-navigate", "will-frame-navigate", "will-redirect"]) {
		const preventDefault = vi.fn();
		win.webContents.emit(name, { preventDefault });
		expect(preventDefault).toHaveBeenCalledOnce();
	}
});

it.each([true, false])(
	"shows after valid layout without stealing focus (workbench focused: %s)",
	(focused) => {
		owner.focused = focused;
		const { token, win } = open();
		for (const edge of [0, -1, NaN, Infinity, 60.5, Number.MAX_VALUE]) {
			layout(token, edge);
			layout(token, 360, edge);
		}
		expect(win.showInactive).not.toHaveBeenCalled();
		expect(win.setContentBounds).not.toHaveBeenCalled();
		expect(layout(token)).toBeNull();
		expect(win.isVisible()).toBe(true);
		expect(win.getContentBounds()).toEqual({ x: -376, y: 56, width: 360, height: 60 });
		expect(win.showInactive).toHaveBeenCalledOnce();
		expect(win.show).not.toHaveBeenCalled();
		expect(win.focus).not.toHaveBeenCalled();
		expect(windowLifecycle.showMainWindow).not.toHaveBeenCalled();
	},
);

it("stays visible as the workbench gains or loses focus, hides, or minimizes", () => {
	const { token, win } = open();
	layout(token);
	owner.focused = false;
	owner.emit("blur");
	expect(win.isVisible()).toBe(true);
	owner.focused = true;
	owner.emit("focus");
	expect(win.isVisible()).toBe(true);
	owner.visible = false;
	owner.emit("hide");
	expect(win.isVisible()).toBe(true);
	owner.visible = true;
	owner.emit("show");
	expect(win.isVisible()).toBe(true);
	owner.minimized = true;
	owner.emit("minimize");
	expect(win.isVisible()).toBe(true);
	owner.minimized = false;
	owner.emit("restore");
	expect(win.isVisible()).toBe(true);
	expect(win.showInactive).toHaveBeenCalledOnce();
	expect(win.hide).not.toHaveBeenCalled();
});

it("resizes an already visible popup in both dimensions, keeping its right edge fixed", () => {
	const { token, win } = open();
	layout(token, 122, 56);
	const compact = { x: -138, y: 56, width: 122, height: 56 };
	expect(win.getContentBounds()).toEqual(compact);
	layout(token, 396, 440);
	const expanded = { x: -412, y: 56, width: 396, height: 440 };
	expect(win.getContentBounds()).toEqual(expanded);
	layout(token, 396, 440);
	layout(token, 122, 56);
	expect(win.getContentBounds()).toEqual(compact);
	expect(vi.mocked(win.setContentBounds).mock.calls).toEqual([[compact], [expanded], [compact]]);
	expect(win.showInactive).toHaveBeenCalledOnce();
});

it("keeps the macOS surface fixed across disclosure and forwards input through its empty area", () => {
	setPlatform("darwin");
	const { token, win } = open();
	layout(token, 138, 68);
	const frame = win.getContentBounds();
	expect(frame.width).toBeGreaterThanOrEqual(412);
	expect(frame.height).toBeGreaterThanOrEqual(452);
	expect(win.setIgnoreMouseEvents).toHaveBeenLastCalledWith(true, { forward: true });
	expect(win.setIgnoreMouseEvents).toHaveBeenCalledBefore(vi.mocked(win.showInactive));

	vi.mocked(win.setContentBounds).mockClear();
	command({ kind: "hit", token, active: true });
	expect(win.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false, { forward: true });
	command({ kind: "hit", token, active: false });
	expect(win.setIgnoreMouseEvents).toHaveBeenLastCalledWith(true, { forward: true });

	native.cursor = { x: -250, y: 150 };
	layout(token, 412, 452);
	expect(win.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false, { forward: true });
	layout(token, 138, 68);
	expect(win.setIgnoreMouseEvents).toHaveBeenLastCalledWith(true, { forward: true });
	expect(win.setContentBounds).not.toHaveBeenCalled();
	expect(win.getContentBounds()).toEqual(frame);
});

it("moves a macOS popup without resizing, remembers only a completed drag, and restores the saved position on reopen", () => {
	setPlatform("darwin");
	const { token, win } = open();
	layout(token, 138, 68);
	const initial = win.getContentBounds();
	command({ kind: "dragMove", token, x: -260, y: 190 });
	expect(win.getContentBounds()).toEqual(initial);
	command({ kind: "dragStart", token, x: -55, y: 75 });
	command({ kind: "dragMove", token, x: -260, y: 190 });
	expect(win.getContentBounds()).toEqual({ ...initial, x: initial.x - 205, y: initial.y + 115 });
	command({ kind: "hit", token, active: false });
	expect(win.setIgnoreMouseEvents).toHaveBeenLastCalledWith(false, { forward: true });
	expect(savePendingActionsPlacement).not.toHaveBeenCalled();
	command({ kind: "dragCancel", token });
	expect(win.getContentBounds()).toEqual(initial);
	expect(savePendingActionsPlacement).not.toHaveBeenCalled();

	command({ kind: "dragStart", token, x: -55, y: 75 });
	command({ kind: "dragMove", token, x: -260, y: 190 });
	command({ kind: "dragEnd", token, x: -277, y: 197 });
	const dropped = { ...initial, x: initial.x - 222, y: initial.y + 122 };
	expect(win.getContentBounds()).toEqual(dropped);
	expect(savePendingActionsPlacement).toHaveBeenCalledExactlyOnceWith({ displayId: 1, right: 222, top: 122 });
	layout(token, 412, 452);
	expect(win.getContentBounds()).toEqual(dropped);
	command({ kind: "close", token });
	const reopened = open();
	layout(reopened.token, 138, 68);
	expect(reopened.win.getContentBounds()).toEqual(dropped);
});

it("remembers a drag to another display and temporarily falls back when that display is removed", () => {
	native.secondary = { id: 2, workArea: { x: 0, y: 40, width: 1400, height: 1000 } };
	const { token, win } = open();
	layout(token, 138, 68);
	command({ kind: "dragStart", token, x: -55, y: 75 });
	command({ kind: "dragEnd", token, x: 700, y: 175 });
	const dropped = { x: 601, y: 156, width: 138, height: 68 };
	expect(win.getContentBounds()).toEqual(dropped);
	expect(savePendingActionsPlacement).toHaveBeenCalledExactlyOnceWith({ displayId: 2, right: 645, top: 100 });
	owner.emit("move");
	expect(win.getContentBounds()).toEqual(dropped);
	layout(token, 412, 452);
	expect(win.getContentBounds()).toEqual({ ...dropped, x: 327, width: 412, height: 452 });

	const disconnected = native.secondary;
	native.secondary = undefined;
	screen.emit("display-removed");
	const fallback = win.getContentBounds();
	expect(fallback.x).toBeGreaterThanOrEqual(native.workArea.x);
	expect(fallback.x + fallback.width).toBeLessThanOrEqual(0);
	expect(savePendingActionsPlacement).toHaveBeenCalledTimes(1);
	native.secondary = disconnected;
	screen.emit("display-added");
	layout(token, 138, 68);
	expect(win.getContentBounds()).toEqual(dropped);
});

it("reapplies the first layout if showing the native window changes its bounds", () => {
	const { token, win } = open();
	native.boundsOnShow = win.getContentBounds();
	layout(token);
	const measured = { x: -376, y: 56, width: 360, height: 60 };
	expect(win.getContentBounds()).toEqual(measured);
	expect(vi.mocked(win.setContentBounds).mock.calls).toEqual([[measured], [measured]]);
});

it("clamps to the work area and reanchors on workbench moves and display changes", () => {
	const { token, win } = open();
	layout(token, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
	expect(win.getContentBounds()).toEqual({ x: -1040, y: 56, width: 1024, height: 768 });
	for (const [i, name] of ["display-added", "display-removed", "display-metrics-changed", "move"].entries()) {
		native.workArea = { x: i * 500, y: -400, width: 500, height: 250 };
		(name === "move" ? owner : screen).emit(name);
		expect(win.getContentBounds()).toEqual({ x: i * 500 + 16, y: -384, width: 468, height: 218 });
	}
});

it("allows an explicit go-to-session restore without hiding the popup and makes replaced tokens inert", () => {
	const previous = open();
	expect(command({ kind: "restore", token: previous.token })).toBe(false);
	const current = open();
	expect(previous.win.destroy).toHaveBeenCalledOnce();
	owner.focused = false;
	layout(previous.token);
	expect(current.win.isVisible()).toBe(false);
	layout(current.token);
	expect(command({ kind: "restore", token: previous.token })).toBe(false);
	vi.mocked(windowLifecycle.showMainWindow).mockImplementationOnce(() => {
		owner.focused = true;
		owner.emit("focus");
		return true;
	});
	expect(command({ kind: "restore", token: current.token })).toBe(true);
	expect(windowLifecycle.showMainWindow).toHaveBeenCalledOnce();
	expect(current.win.isVisible()).toBe(true);
	command({ kind: "close", token: previous.token });
	expect(current.win.isVisible()).toBe(true);
	expect(command({ kind: "close", token: current.token })).toBeNull();
	expect(current.win.destroy).toHaveBeenCalledOnce();
	expect(command({ kind: "restore", token: current.token })).toBe(false);
});

it("never adopts a native create callback that arrives after token replacement", async () => {
	const old = pendingActionsPopup(owner, "about:blank", prepare());
	const current = open();
	old?.createWindow?.({});
	const stale = native.windows.at(-1) as FakeWindow;
	await new Promise<void>((resolve) => setImmediate(resolve));
	expect(stale.isDestroyed()).toBe(true);
	expect(current.win.isDestroyed()).toBe(false);
});

it.each(["reload", "owner-crash", "owner-closed", "popup-crash", "popup-closed", "quit", "session-end"])(
	"cleans up the capability and native listeners on %s",
	(reason) => {
		const { token, win } = open();
		owner.focused = false;
		layout(token);
		owner.webContents.emit("did-start-navigation", { isMainFrame: false, isSameDocument: false });
		owner.webContents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: true });
		expect(win.isVisible()).toBe(true);
		switch (reason) {
			case "reload":
				owner.webContents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
				break;
			case "owner-crash":
				owner.webContents.emit("render-process-gone");
				break;
			case "owner-closed":
				owner.destroy();
				break;
			case "popup-crash":
				win.webContents.emit("render-process-gone");
				break;
			case "popup-closed":
				win.destroy();
				break;
			case "quit":
				app.emit("before-quit");
				break;
			case "session-end":
				owner.emit("session-end");
				break;
		}
		expect(win.destroy).toHaveBeenCalledOnce();
		expect(pendingActionsPopup(owner, "about:blank", token)).toBeUndefined();
		expect(screen.listenerCount("display-metrics-changed")).toBe(0);
		expect(owner.listenerCount("move")).toBe(0);
		expect(owner.listenerCount("restore")).toBe(0);
		expect(app.listenerCount("before-quit")).toBe(0);
	},
);

it("expires an unopened token and an unmeasured popup", () => {
	vi.useFakeTimers();
	const unopened = prepare();
	vi.advanceTimersByTime(15_000);
	expect(pendingActionsPopup(owner, "about:blank", unopened)).toBeUndefined();
	const { win } = open();
	vi.advanceTimersByTime(15_000);
	expect(win.destroy).toHaveBeenCalledOnce();
});

it("returns no token on Wayland; explicit X11 still permits the overlay", () => {
	const platform = Object.getOwnPropertyDescriptor(process, "platform");
	Object.defineProperty(process, "platform", { configurable: true, value: "linux" });
	try {
		vi.stubEnv("XDG_SESSION_TYPE", "wayland");
		expect(command({ kind: "prepare" })).toBeNull();
		native.ozone = "x11";
		expect(prepare()).toMatch(/^pending-actions-/);
	} finally {
		if (platform) Object.defineProperty(process, "platform", platform);
	}
});
