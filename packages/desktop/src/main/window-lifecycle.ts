import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { DESKTOP_TRAY_COPY, IpcChannels } from "@percho/shared";
import { app, type BrowserWindow, Menu, nativeImage, Tray } from "electron";
import { appIdentity, releaseChannel } from "./app-identity";
import { sendToWindow } from "./ipc/send";
import { getWorkbenchWindow } from "./workbench-window";

const QUIT_ACK_TIMEOUT_MS = 1500;
type QuitRequest = { id: string; shown: boolean };

/** Owns only the desktop window/quit intent, never sessions or execution resources. */
class WindowLifecycle {
	private started = false;
	private tray?: Tray;
	private language?: "zh" | "en";
	private guard = false;
	private quitting = false;
	private rendererUnresponsive = false;
	private rendererGone = false;
	private pending?: QuitRequest;
	private probe?: symbol;
	private timer?: ReturnType<typeof setTimeout>;

	get isQuitting(): boolean {
		return this.quitting;
	}

	bind(window: BrowserWindow): void {
		this.rendererUnresponsive = false;
		this.rendererGone = false;
		window.on("unresponsive", () => {
			if (getWorkbenchWindow() === window) this.rendererUnresponsive = true;
		});
		window.on("responsive", () => {
			if (getWorkbenchWindow() === window) this.rendererUnresponsive = false;
		});
		window.webContents.on("render-process-gone", () => {
			if (getWorkbenchWindow() === window) this.rendererGone = true;
		});
		window.webContents.on("did-finish-load", () => {
			if (getWorkbenchWindow() === window) this.rendererGone = false;
		});
		window.once("closed", () => {
			if (getWorkbenchWindow()) return;
			this.clearRequest(false);
			this.destroyTray();
			this.guard = false;
			// 辅助窗口还在时不会触发 window-all-closed，但工作台真正关闭仍应退出。
			if (this.started && process.platform !== "darwin") this.quit();
		});
	}

	/** Called only once storage and the workbench are ready. */
	start(): void {
		if (this.quitting || !getWorkbenchWindow()) return;
		this.started = true;
		if (process.platform !== "win32") return;
		if (this.tray && !this.tray.isDestroyed()) return;
		this.language ??= app.getLocale().startsWith("zh") ? "zh" : "en";
		try {
			const icon = nativeImage.createFromPath(
				join(
					app.isPackaged
						? join(process.resourcesPath, "desktop-icons")
						: join(import.meta.dirname, "../../build"),
					releaseChannel === "stable" ? "icon.png" : `icon-${releaseChannel}.png`,
				),
			);
			if (icon.isEmpty()) throw new Error("Tray icon is empty");
			this.tray = new Tray(icon);
			this.tray.setToolTip(appIdentity.name);
			this.tray.on("click", () => this.showMainWindow());
			this.updateMenu();
		} catch (error) {
			this.destroyTray();
			console.warn("Windows tray unavailable; keeping the ordinary close/quit fallback", error);
		}
	}

	setLanguage(language: "zh" | "en"): void {
		this.language = language;
		this.updateMenu();
	}

	private updateMenu(): void {
		if (!this.tray || this.tray.isDestroyed()) return;
		const copy = DESKTOP_TRAY_COPY[this.language ?? "en"];
		this.tray.setContextMenu(
			Menu.buildFromTemplate([
				{
					label: copy.show,
					click: () => {
						this.showMainWindow();
					},
				},
				{ label: copy.quit, click: () => this.requestQuit() },
			]),
		);
	}

	showMainWindow(): boolean {
		const window = getWorkbenchWindow();
		if (this.quitting || !window) return false;
		if (window.isMinimized()) window.restore();
		window.show();
		window.focus();
		return true;
	}

	handleClose(event: { preventDefault(): void }): void {
		const window = getWorkbenchWindow();
		if (this.quitting || !window) return;
		if (process.platform === "darwin") {
			event.preventDefault();
			window.hide();
		} else if (process.platform === "win32") {
			if (this.tray && !this.tray.isDestroyed()) {
				event.preventDefault();
				this.clearRequest(true);
				window.hide();
			} else if (this.guard && !window.webContents.isDestroyed()) {
				event.preventDefault();
				this.requestQuit();
			}
		}
	}

	setQuitGuard(enabled: boolean): void {
		if (this.quitting || this.guard === enabled) return;
		this.guard = enabled;
		const request = this.pending;
		if (!request) return;
		if (!enabled) {
			// Reload loses the document, not the user\'s explicit exit. Old document replies expire.
			request.id = randomUUID();
			this.probe = undefined;
			if (request.shown) {
				request.shown = false;
				this.waitForDialog(request);
			}
		} else {
			try {
				this.showMainWindow();
				const window = getWorkbenchWindow();
				if (window) sendToWindow(window, IpcChannels.QuitRequested, { requestId: request.id });
			} catch {
				this.quit();
			}
		}
	}

	private waitForDialog(request: QuitRequest): void {
		clearTimeout(this.timer);
		this.timer = setTimeout(() => {
			if (this.pending === request && !request.shown) this.quit();
		}, QUIT_ACK_TIMEOUT_MS);
	}

	private requestQuit(): void {
		if (this.quitting) return;
		try {
			this.showMainWindow();
			const window = getWorkbenchWindow();
			if (
				!this.guard ||
				!window ||
				window.webContents.isDestroyed() ||
				this.rendererUnresponsive ||
				this.rendererGone
			) {
				this.quit();
				return;
			}
			if (this.pending) {
				if (this.pending.shown) this.probeRenderer(window, this.pending.id);
				return;
			}
			const request = { id: randomUUID(), shown: false };
			this.pending = request;
			this.waitForDialog(request);
			sendToWindow(window, IpcChannels.QuitRequested, { requestId: request.id });
		} catch (error) {
			console.warn("Unable to show quit confirmation", error);
			this.quit();
		}
	}

	/** A repeated explicit exit must also work when Electron never emits unresponsive. */
	private probeRenderer(window: BrowserWindow, id: string): void {
		if (this.probe) return;
		const probe = Symbol();
		this.probe = probe;
		const current = () => this.probe === probe && this.pending?.id === id;
		this.timer = setTimeout(() => {
			if (current()) this.quit();
		}, QUIT_ACK_TIMEOUT_MS);
		// This only tests the renderer event loop; it does not execute any application action.
		void window.webContents.executeJavaScript("void 0").then(
			() => {
				if (!current()) return;
				this.probe = undefined;
				clearTimeout(this.timer);
				this.timer = undefined;
			},
			() => {
				if (current()) this.quit();
			},
		);
	}

	ackQuitDialog(id: string): void {
		if (!this.pending || this.pending.id !== id || this.pending.shown) return;
		this.pending.shown = true;
		clearTimeout(this.timer);
		this.timer = undefined;
	}

	cancelQuit(id: string): void {
		if (this.pending && this.pending.id === id) this.clearRequest(true);
	}

	confirmQuit(id: string): void {
		if (this.pending && this.pending.id === id) this.quit();
	}

	private clearRequest(notify: boolean): void {
		const hadRequest = !!this.pending;
		this.pending = undefined;
		this.probe = undefined;
		clearTimeout(this.timer);
		this.timer = undefined;
		const window = getWorkbenchWindow();
		if (notify && hadRequest && window) {
			try {
				sendToWindow(window, IpcChannels.QuitRequested, { requestId: null });
			} catch (error) {
				console.warn("Unable to dismiss quit confirmation", error);
			}
		}
	}

	private destroyTray(): void {
		if (this.tray && !this.tray.isDestroyed()) this.tray.destroy();
		this.tray = undefined;
	}

	markQuitting(): void {
		this.quitting = true;
		this.clearRequest(false);
		this.destroyTray();
	}

	private quit(): void {
		if (this.quitting) return;
		this.markQuitting();
		app.quit();
	}
}

export const windowLifecycle = new WindowLifecycle();
