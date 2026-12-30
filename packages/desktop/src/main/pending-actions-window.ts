import { randomUUID } from "node:crypto";
import type { PendingActionsWindowCommand } from "@percho/shared";
import {
	app,
	BrowserWindow,
	type IpcMainInvokeEvent,
	screen,
	type WindowOpenHandlerResponse,
} from "electron";
import {
	loadPendingActionsPlacement,
	PENDING_ACTIONS_CANVAS,
	type PendingActionsPlacement,
	pendingActionsFrame,
	pendingActionsPlacementAt,
	savePendingActionsPlacement,
} from "./pending-actions-placement";
import { windowLifecycle } from "./window-lifecycle";
import { getWorkbenchWindow, isWorkbenchMainFrame } from "./workbench-window";

const READY_TIMEOUT_MS = 15_000;
const overlays = new WeakMap<BrowserWindow, PendingActionsWindow>();
type Size = Pick<Electron.Rectangle, "width" | "height">;

function canPositionOverlay(): boolean {
	if (process.platform !== "linux") return true;
	const ozone = app.commandLine.getSwitchValue("ozone-platform");
	if (ozone && ozone !== "auto") return ozone === "x11";
	return (
		process.env.XDG_SESSION_TYPE !== "wayland" &&
		(!!process.env.XDG_SESSION_TYPE || !process.env.WAYLAND_DISPLAY)
	);
}

function validEdge(value: number): boolean {
	return Number.isSafeInteger(value) && value > 0;
}

function validDragPoint({ x, y }: Electron.Point): boolean {
	return Math.abs(x) < 1e7 && Math.abs(y) < 1e7;
}

class PendingActionsWindow {
	readonly token = `pending-actions-${randomUUID()}`;
	private readonly contents: Electron.WebContents;
	private readonly timer: ReturnType<typeof setTimeout>;
	private window?: BrowserWindow;
	private size?: Size;
	// Cocoa's position and Chromium's viewport may advance on different frames.
	// Keep the backing window steady as the DOM opens and closes on macOS.
	private canvas = process.platform === "darwin" ? PENDING_ACTIONS_CANVAS : undefined;
	private interactive?: boolean;
	private opened = false;
	private placement = loadPendingActionsPlacement();
	private drag?: { start: Electron.Point; anchor: Electron.Point; preview?: PendingActionsPlacement };

	constructor(readonly owner: BrowserWindow) {
		this.contents = owner.webContents;
		this.timer = setTimeout(this.close, READY_TIMEOUT_MS);
		owner.on("move", this.sync);
		owner.on("restore", this.sync);
		screen.on("display-added", this.sync);
		screen.on("display-removed", this.sync);
		screen.on("display-metrics-changed", this.sync);
		owner.once("closed", this.close);
		owner.once("session-end", this.close);
		this.contents.on("did-start-navigation", this.onNavigation);
		this.contents.once("render-process-gone", this.close);
		this.contents.once("destroyed", this.close);
		app.once("before-quit", this.close);
	}

	private onNavigation = (details: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>) => {
		if (details.isMainFrame && !details.isSameDocument) this.close();
	};

	private get reservation(): Size {
		return (
			this.canvas ?? {
				width: Math.max(PENDING_ACTIONS_CANVAS.width, this.size?.width ?? 0),
				height: Math.max(PENDING_ACTIONS_CANVAS.height, this.size?.height ?? 0),
			}
		);
	}

	private bounds(size: Size): Electron.Rectangle {
		const placement = this.drag?.preview ?? this.placement;
		const display =
			(placement && screen.getAllDisplays().find(({ id }) => id === placement.displayId)) ??
			screen.getDisplayMatching(this.owner.getBounds());
		return pendingActionsFrame(display.workArea, size, this.reservation, placement);
	}

	private applyBounds(win: BrowserWindow, bounds: Electron.Rectangle): void {
		// The portal measures its DOM box, so size the web contents, not the native frame.
		const current = win.getContentBounds();
		if (
			current.x !== bounds.x ||
			current.y !== bounds.y ||
			current.width !== bounds.width ||
			current.height !== bounds.height
		) {
			win.setContentBounds(bounds);
		}
	}

	private sync = () => {
		const win = this.window;
		if (!win || win.isDestroyed() || !this.size) return;
		if (this.owner.isDestroyed() || windowLifecycle.isQuitting) return this.close();
		const bounds = this.bounds(this.canvas ?? this.size);
		this.applyBounds(win, bounds);
		if (this.canvas) {
			// The cursor might already be over the capsule before the first forwarded move,
			// or remain stationary while the interactive area collapses underneath it.
			const hit = this.bounds(this.size);
			const { x, y } = screen.getCursorScreenPoint();
			this.setInteractive(x >= hit.x && x < hit.x + hit.width && y >= hit.y && y < hit.y + hit.height);
		}
		if (!win.isVisible()) {
			win.showInactive();
			// A window manager can adjust the bounds when mapping a previously hidden window.
			this.applyBounds(win, bounds);
		}
	};

	close = () => {
		if (overlays.get(this.owner) !== this) return;
		overlays.delete(this.owner);
		clearTimeout(this.timer);
		this.owner.off("move", this.sync);
		this.owner.off("restore", this.sync);
		screen.off("display-added", this.sync);
		screen.off("display-removed", this.sync);
		screen.off("display-metrics-changed", this.sync);
		this.owner.off("closed", this.close);
		this.owner.off("session-end", this.close);
		this.contents.off("did-start-navigation", this.onNavigation);
		this.contents.off("render-process-gone", this.close);
		this.contents.off("destroyed", this.close);
		app.off("before-quit", this.close);
		const win = this.window;
		this.window = undefined;
		if (win && !win.isDestroyed()) win.destroy();
	};

	open(): WindowOpenHandlerResponse {
		if (this.opened || windowLifecycle.isQuitting) return { action: "deny" };
		this.opened = true;
		const options: Electron.BrowserWindowConstructorOptions = {
			...this.bounds(this.canvas ?? { width: 1, height: 1 }),
			show: false,
			transparent: true,
			frame: false,
			hasShadow: false,
			resizable: false,
			movable: false,
			maximizable: false,
			minimizable: false,
			fullscreenable: false,
			alwaysOnTop: true,
			skipTaskbar: true,
			focusable: true,
			acceptFirstMouse: true,
			webPreferences: {
				preload: undefined,
				sandbox: true,
				contextIsolation: true,
				nodeIntegration: false,
				webviewTag: false,
				backgroundThrottling: false,
			},
		};
		return {
			action: "allow",
			overrideBrowserWindowOptions: options,
			createWindow: (native) => {
				// Keep Chromium's WebContents so the opener can portal into the same-origin document.
				const win = new BrowserWindow({
					...native,
					...options,
					webPreferences: { ...native.webPreferences, ...options.webPreferences },
				});
				const deny = (event: { preventDefault(): void }) => event.preventDefault();
				win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
				win.webContents.on("will-navigate", deny);
				win.webContents.on("will-frame-navigate", deny);
				win.webContents.on("will-redirect", deny);
				// Electron may deliver native creation after the capability has been invalidated.
				if (overlays.get(this.owner) !== this) {
					const contents = win.webContents;
					setImmediate(() => {
						if (!win.isDestroyed()) win.destroy();
					});
					return contents;
				}
				this.window = win;
				win.once("closed", this.close);
				win.webContents.once("render-process-gone", this.close);
				return win.webContents;
			},
		};
	}

	layout(width: number, height: number): void {
		if (!this.window || !validEdge(width) || !validEdge(height)) return;
		clearTimeout(this.timer);
		this.size = { width, height };
		if (this.canvas && (width > this.canvas.width || height > this.canvas.height)) {
			this.canvas = {
				width: Math.max(width, this.canvas.width),
				height: Math.max(height, this.canvas.height),
			};
		}
		this.sync();
	}

	setInteractive(active: boolean): void {
		const win = this.window;
		if (!this.canvas || !win || win.isDestroyed()) return;
		// Even if the cursor outruns a native reposition, keep the pointer capture alive.
		const interactive = this.drag !== undefined || active;
		if (this.interactive === interactive) return;
		this.interactive = interactive;
		win.setIgnoreMouseEvents(!interactive, { forward: true });
	}

	startDrag(point: Electron.Point): void {
		const win = this.window;
		if (this.drag || !win || win.isDestroyed() || !win.isVisible() || !validDragPoint(point)) return;
		const frame = win.getContentBounds();
		this.drag = { start: point, anchor: { x: frame.x + frame.width, y: frame.y } };
		this.setInteractive(true);
	}

	moveDrag(point: Electron.Point): void {
		const drag = this.drag;
		if (!drag || !validDragPoint(point)) return;
		const display = screen.getDisplayNearestPoint({ x: Math.round(point.x), y: Math.round(point.y) });
		drag.preview = pendingActionsPlacementAt(
			display,
			{ x: drag.anchor.x + point.x - drag.start.x, y: drag.anchor.y + point.y - drag.start.y },
			this.reservation,
		);
		this.sync();
	}

	endDrag(point: Electron.Point): void {
		if (!this.drag) return;
		if (validDragPoint(point)) this.moveDrag(point);
		const placement = this.drag?.preview;
		if (placement) this.placement = placement;
		this.cancelDrag();
		if (placement) savePendingActionsPlacement(placement);
	}

	cancelDrag(): void {
		if (!this.drag) return;
		this.drag = undefined;
		this.sync();
	}

	restore(): boolean {
		const win = this.window;
		return !!win && !win.isDestroyed() && win.isVisible() && windowLifecycle.showMainWindow();
	}
}

export function pendingActionsPopup(owner: BrowserWindow, url: string, frameName: string) {
	const overlay = overlays.get(owner);
	if (overlay && frameName === overlay.token) {
		return url === "about:blank" ? overlay.open() : { action: "deny" as const };
	}
}

export function pendingActionsWindowCommand(
	command: PendingActionsWindowCommand,
	event?: IpcMainInvokeEvent,
): string | boolean | null {
	const owner = getWorkbenchWindow();
	if (!owner || !event?.senderFrame || !isWorkbenchMainFrame(event)) {
		throw new Error("Invalid pending actions window source");
	}
	const overlay = overlays.get(owner);
	if (command.kind === "prepare") {
		if (windowLifecycle.isQuitting || owner.isDestroyed() || !canPositionOverlay()) return null;
		overlay?.close();
		const next = new PendingActionsWindow(owner);
		overlays.set(owner, next);
		return next.token;
	}
	if (!overlay || command.token !== overlay.token) return command.kind === "restore" ? false : null;
	switch (command.kind) {
		case "restore":
			return overlay.restore();
		case "layout":
			overlay.layout(command.width, command.height);
			break;
		case "hit":
			overlay.setInteractive(command.active);
			break;
		case "dragStart":
			overlay.startDrag(command);
			break;
		case "dragMove":
			overlay.moveDrag(command);
			break;
		case "dragEnd":
			overlay.endDrag(command);
			break;
		case "dragCancel":
			overlay.cancelDrag();
			break;
		case "close":
			overlay.close();
			break;
	}
	return null;
}
