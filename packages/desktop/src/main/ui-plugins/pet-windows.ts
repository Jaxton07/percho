import { randomUUID } from "node:crypto";
import { type DesktopPetCommand, type DesktopPetSpec, isPetScale, UI_REGIONS } from "@percho/shared";
import { app, BrowserWindow, Menu, screen, type WindowOpenHandlerResponse } from "electron";
import type { UiPluginManager } from "./manager";
import {
	type Placement,
	type Point,
	parsePlacement,
	placePet,
	resizePet,
	restorePet,
	type Size,
} from "./pet-placement";

// A name is a single-use window.open capability, not a plugin-supplied URL or window option.
const pets = new Map<string, PetWindow>();

type Bounds = Point & Size;

// Electron's forward:true only delivers forwarded mouse moves where Chromium
// owns the native window directly. On Windows the desktop pet is an
// about:blank portal opened with window.open; its moved messages are never
// forwarded, so the window stays click-through. Both Windows and X11 probe
// the cursor instead of relying on forwarded moves.
function usesPointerProbe(platform: NodeJS.Platform = process.platform) {
	return platform === "win32" || platform === "linux";
}

export function desktopPetsUnsupported() {
	if (process.platform !== "linux") return false;
	const backend = app.commandLine.getSwitchValue("ozone-platform");
	if (backend && backend !== "auto") return backend !== "x11";
	return (
		process.env.XDG_SESSION_TYPE === "wayland" ||
		(!process.env.XDG_SESSION_TYPE && !!process.env.WAYLAND_DISPLAY)
	);
}

function legacyPoint(name: string, id: string, offset: unknown, owner: BrowserWindow, spec: DesktopPetSpec) {
	if (
		id !== "pet" ||
		(name !== "ds-whale-maid" && name !== "ds-whale-maid-q") ||
		!offset ||
		typeof offset !== "object"
	)
		return;
	const { x, y } = offset as Point;
	if (!Number.isFinite(x) || !Number.isFinite(y)) return;
	const content = owner.getContentBounds();
	// The old bottom-right overlay had a 20px outer margin and a 10px viewport inset.
	const axis = (length: number, body: number, delta: number) =>
		Math.max(10, Math.min(length - body - 10, length - body - 20 + delta));
	return {
		x: content.x + axis(content.width, spec.width, x),
		y: content.y + axis(content.height, spec.height, y),
	};
}

// Use the pointer sample that generated the event. A later IPC-time cursor may
// already be on a different display. Keep native bounds inside signed int range.
function validPointer({ x, y }: Point) {
	return Number.isFinite(x) && Number.isFinite(y) && Math.abs(x) < 1e7 && Math.abs(y) < 1e7;
}
function sizeAt(spec: DesktopPetSpec, percent: number) {
	return { width: (spec.width * percent) / 100, height: (spec.height * percent) / 100 };
}

class PetWindow {
	readonly token = `pet-${randomUUID()}`;
	window?: BrowserWindow;
	private body: Bounds;
	private size: Size;
	private placement: Placement;
	private grab?: Point;
	private menu?: Menu;
	private timer?: NodeJS.Timeout;
	private hitTimer?: NodeJS.Timeout;
	private previewOrigin?: Bounds;
	private interactive = false;
	private needsInitialSave: boolean;
	private readonly key: string;
	constructor(
		readonly owner: BrowserWindow,
		readonly manager: UiPluginManager,
		readonly name: string,
		readonly id: string,
		readonly spec: DesktopPetSpec,
		private savedPercent: number,
		state: Record<string, unknown>,
	) {
		this.key = `pet-position.${id}`;
		this.size = sizeAt(spec, savedPercent);
		const stored = parsePlacement(state[this.key]);
		this.needsInitialSave = !stored;
		const areas = screen.getAllDisplays();
		if (stored) {
			this.placement = stored;
			this.body = restorePet(stored, this.size, areas, screen.getPrimaryDisplay());
		} else {
			const area = screen.getDisplayMatching(owner.getContentBounds());
			const work = area.workArea;
			const legacy = legacyPoint(name, id, state.offset, owner, spec);
			const point = legacy ?? {
				x: work.x + work.width - this.size.width - 20,
				y: work.y + work.height - this.size.height - 20,
			};
			if (!legacy) {
				// Only stagger new defaults. Never rearrange positions deliberately saved on top of one another.
				for (const other of [...pets.values()].sort((a, b) => b.body.x - a.body.x)) {
					const b = other.body;
					if (
						point.x < b.x + b.width &&
						point.x + this.size.width > b.x &&
						point.y < b.y + b.height &&
						point.y + this.size.height > b.y
					)
						point.x = b.x - this.size.width - 12;
				}
			}
			const initial = placePet(point, this.size, legacy ? areas : [area]);
			this.body = initial.bounds;
			this.placement = initial.placement;
		}
		pets.set(this.token, this);
		owner.webContents.once("did-start-loading", this.close);
		owner.webContents.once("render-process-gone", this.close);
		owner.webContents.once("destroyed", this.close);
		this.timer = setTimeout(this.close, 15000);
	}

	private outer() {
		const pad = Math.round((this.body.width / this.spec.width) * this.spec.padding);
		return {
			x: Math.round(this.body.x) - pad,
			y: Math.round(this.body.y) - pad,
			width: Math.round(this.body.width) + 2 * pad,
			height: Math.round(this.body.height) + 2 * pad,
		};
	}
	private layout() {
		this.window?.setBounds(this.outer());
	}
	private restore = () => {
		this.grab = undefined;
		const areas = screen.getAllDisplays();
		const fallback = screen.getPrimaryDisplay();
		if (this.previewOrigin) {
			this.previewOrigin = restorePet(this.placement, sizeAt(this.spec, this.savedPercent), areas, fallback);
			this.body = resizePet(this.previewOrigin, this.size, areas);
		} else {
			this.body = restorePet(this.placement, this.size, areas, fallback);
		}
		this.layout();
	};
	private save() {
		const patch = [{ key: this.key, json: JSON.stringify(this.placement) }];
		return this.manager.pluginState
			.apply(this.name, patch)
			.catch(() => console.warn("[desktop.pet] Failed to save placement", this.name));
	}
	close = () => {
		if (!pets.delete(this.token)) return;
		if (this.window && !this.window.isDestroyed()) this.menu?.closePopup(this.window);
		clearTimeout(this.timer);
		clearInterval(this.hitTimer);
		this.owner.webContents.off("did-start-loading", this.close);
		this.owner.webContents.off("render-process-gone", this.close);
		this.owner.webContents.off("destroyed", this.close);
		screen.off("display-added", this.restore);
		screen.off("display-removed", this.restore);
		screen.off("display-metrics-changed", this.restore);
		if (this.window && !this.window.isDestroyed()) this.window.destroy();
	};
	open(): WindowOpenHandlerResponse {
		const options: Electron.BrowserWindowConstructorOptions = {
			...this.outer(),
			show: false,
			transparent: true,
			frame: false,
			resizable: false,
			maximizable: false,
			minimizable: false,
			fullscreenable: false,
			hasShadow: false,
			focusable: false,
			alwaysOnTop: true,
			skipTaskbar: true,
			acceptFirstMouse: true,
			enableLargerThanScreen: true,
			webPreferences: { sandbox: true, nodeIntegration: false, contextIsolation: true },
		};
		return {
			action: "allow",
			overrideBrowserWindowOptions: options,
			createWindow: (native) => {
				// Preserve the WebContents created by Chromium for the opener/portal relationship.
				const win = new BrowserWindow({
					...native,
					...options,
					webPreferences: { ...native.webPreferences, ...options.webPreferences, preload: undefined },
				});
				this.window = win;
				win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
				win.webContents.on("will-navigate", (event) => event.preventDefault());
				win.webContents.once("render-process-gone", this.close);
				win.once("closed", this.close);
				win.setIgnoreMouseEvents(true, { forward: !usesPointerProbe() });
				if (usesPointerProbe()) this.watchPointer(win);
				screen.on("display-added", this.restore);
				screen.on("display-removed", this.restore);
				screen.on("display-metrics-changed", this.restore);
				return win.webContents;
			},
		};
	}
	// macOS receives forwarded mouse moves; Windows (portal window) and X11 probe the cursor.
	// On X11, setShape would also clip the animated pixels outside the hit area.
	private watchPointer(win: BrowserWindow) {
		const points = this.spec.hitArea.split(",").map((pair) => {
			const [x, y] = pair.trim().split(/\s+/).map(parseFloat);
			return { x: Number(x), y: Number(y) };
		});
		this.hitTimer = setInterval(() => {
			if (this.grab) return;
			const cursor = screen.getCursorScreenPoint();
			const x = (100 * (cursor.x - this.body.x)) / this.body.width;
			const y = (100 * (cursor.y - this.body.y)) / this.body.height;
			let inside = false;
			if (x >= 0 && x <= 100 && y >= 0 && y <= 100) {
				let prev = points.at(-1) as Point;
				for (const next of points) {
					if (
						prev.y > y !== next.y > y &&
						x < ((next.x - prev.x) * (y - prev.y)) / (next.y - prev.y) + prev.x
					)
						inside = !inside;
					prev = next;
				}
			}
			if (inside !== this.interactive) {
				this.interactive = inside;
				win.setIgnoreMouseEvents(!inside);
			}
		}, 32);
	}
	// Only labels cross IPC. Commands stay in the originating React tree.
	popupMenu(labels: string[], backLabel: string): Promise<string | null> | null {
		const window = this.window;
		if (
			!window ||
			this.menu ||
			this.grab ||
			!Array.isArray(labels) ||
			!labels.length ||
			labels.length > 12 ||
			[...labels, backLabel].some(
				(label) => typeof label !== "string" || !label.trim() || label.length > 80 || /[\r\n\0]/.test(label),
			)
		)
			return null;
		return new Promise((resolve) => {
			const menu = Menu.buildFromTemplate([
				...labels.map((label, index) => ({
					label,
					click: () =>
						resolve(pets.has(this.token) && this.manager.canUseState(this.name) ? String(index) : null),
				})),
				{ type: "separator" },
				{
					label: backLabel,
					click: () => {
						if (pets.has(this.token) && !this.owner.isDestroyed()) {
							this.owner.show();
							this.owner.focus();
						}
						resolve(null);
					},
				},
			]);
			this.menu = menu;
			menu.popup({
				window,
				callback: () => {
					this.menu = undefined;
					// Cocoa can close the menu just before dispatching the item click.
					setTimeout(() => resolve(null), 100);
				},
			});
		});
	}
	async handle(command: Exclude<DesktopPetCommand, { kind: "prepare" | "menu" }>) {
		const win = this.window;
		if (!win) return;
		switch (command.kind) {
			case "show":
				clearTimeout(this.timer);
				win.showInactive();
				this.layout();
				if (this.needsInitialSave) {
					this.needsInitialSave = false;
					await this.save();
				}
				break;
			case "hit":
				if (!this.grab && typeof command.active === "boolean" && command.active !== this.interactive) {
					this.interactive = command.active;
					win.setIgnoreMouseEvents(!command.active, { forward: !usesPointerProbe() });
				}
				break;
			case "start": {
				if (!validPointer(command)) return;
				this.grab = { x: command.x - this.body.x, y: command.y - this.body.y };
				break;
			}
			case "move":
			case "drop": {
				if (!this.grab || !validPointer(command)) return;
				const p = command;
				const next = { x: p.x - this.grab.x, y: p.y - this.grab.y };
				if (command.kind === "move") {
					this.body = { ...this.body, ...next };
					this.layout();
				} else {
					const result = placePet(next, this.size, screen.getAllDisplays(), p);
					this.grab = undefined;
					this.placement = result.placement;
					this.body = result.bounds;
					this.layout();
					await this.save();
				}
				break;
			}
			case "cancel":
				if (this.grab) this.restore();
				break;
			case "resize": {
				if (!isPetScale(command.percent) || typeof command.commit !== "boolean") return;
				if (command.commit && command.percent === this.savedPercent) {
					if (this.previewOrigin) {
						this.body = this.previewOrigin;
						this.previewOrigin = undefined;
						this.size = sizeAt(this.spec, this.savedPercent);
						this.layout();
					}
					return;
				}
				const areas = screen.getAllDisplays();
				this.size = sizeAt(this.spec, command.percent);
				this.previewOrigin ??= this.body;
				this.body = resizePet(this.previewOrigin, this.size, areas);
				this.layout();
				if (command.commit) {
					this.savedPercent = command.percent;
					this.previewOrigin = undefined;
					if (areas.some((a) => a.id === this.placement.displayId)) {
						this.placement = placePet(this.body, this.body, areas).placement;
						await this.save();
					}
				}
				break;
			}
		}
	}
}

export function petPopup(owner: BrowserWindow, url: string, frameName: string) {
	const pet = pets.get(frameName);
	if (url === "about:blank" && pet && pet.owner === owner && !pet.window && pet.manager.canUseState(pet.name))
		return pet.open();
}
export function closeDisabledPets() {
	for (const pet of pets.values()) if (!pet.manager.canUseState(pet.name)) pet.close();
}
export async function petCommand(
	owner: BrowserWindow,
	manager: UiPluginManager,
	command: DesktopPetCommand,
): Promise<string | null> {
	if (!command) return null;
	if (command.kind === "prepare") {
		const { name, id, percent } = command;
		if (
			typeof name !== "string" ||
			!isPetScale(percent) ||
			!manager.canUseState(name) ||
			desktopPetsUnsupported()
		)
			return null;
		const spec = manager
			.info(name)
			?.contributions.find((c) => c.region === UI_REGIONS.DesktopPet && c.id === id)?.pet;
		if (!spec) return null;
		const state = await manager.pluginState.read(name);
		if (owner.isDestroyed() || !manager.canUseState(name)) return null;
		for (const pet of pets.values())
			if (pet.owner === owner && pet.name === name && pet.id === id) pet.close();
		return new PetWindow(owner, manager, name, id, spec, percent, state).token;
	}
	const pet = pets.get(command.token);
	if (!pet || pet.owner !== owner) return null;
	if (command.kind === "close" || !manager.canUseState(pet.name)) pet.close();
	else if (command.kind === "menu") return pet.popupMenu(command.labels, command.backLabel);
	else await pet.handle(command);
	return null;
}
