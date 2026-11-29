import { EventEmitter } from "node:events";
import { beforeEach, expect, it, vi } from "vitest";

const native = vi.hoisted(() => ({ menu: null as Electron.Menu | null }));
vi.mock("electron", () => ({ Menu: { getApplicationMenu: () => native.menu } }));

import { lockWindowZoom } from "./window-zoom";

function windowFixture() {
	let zoom = 0.912870929;
	const contents = Object.assign(new EventEmitter(), {
		setZoomFactor: vi.fn((value: number) => {
			zoom = value;
		}),
		getZoomFactor: () => zoom,
		setVisualZoomLevelLimits: vi.fn(async () => {}),
	});
	const window = Object.assign(new EventEmitter(), { webContents: contents });
	lockWindowZoom(window as unknown as Electron.BrowserWindow);
	return { window, contents };
}
beforeEach(() => {
	native.menu = null;
});

it("waits for the first paint before setting zoom, then restores 100% on reload", () => {
	const { window, contents } = windowFixture();
	contents.emit("dom-ready");
	expect(contents.setZoomFactor).not.toHaveBeenCalled();
	expect(contents.setVisualZoomLevelLimits).not.toHaveBeenCalled();
	window.emit("ready-to-show");
	expect(contents.getZoomFactor()).toBe(1);
	expect(contents.setVisualZoomLevelLimits).toHaveBeenCalledWith(1, 1);
	contents.setZoomFactor(0.912870929);
	contents.emit("dom-ready");
	expect(contents.getZoomFactor()).toBe(1);
	const event = { preventDefault: vi.fn() };
	contents.setZoomFactor(1.2);
	contents.emit("zoom-changed", event, "in");
	expect(event.preventDefault).toHaveBeenCalledOnce();
	expect(contents.getZoomFactor()).toBe(1);
});

it.each(["+", "=", "-", "0"])("blocks zoom key %s with either platform modifier", (key) => {
	const { contents } = windowFixture();
	for (const modifier of ["meta", "control"]) {
		const event = { preventDefault: vi.fn() };
		contents.emit("before-input-event", event, { key, [modifier]: true });
		expect(event.preventDefault).toHaveBeenCalledOnce();
	}
});

it.each([
	{ key: "-" },
	{ key: "+" },
	{ key: "0" },
	{ key: "c", meta: true },
	{ key: "v", control: true },
	{ key: "z", meta: true },
	{ key: "f", meta: true, control: true },
	{ key: "=", control: true, alt: true },
])("keeps ordinary typing, editing and fullscreen shortcuts (%j)", (input) => {
	const { contents } = windowFixture();
	const event = { preventDefault: vi.fn() };
	contents.emit("before-input-event", event, input);
	expect(event.preventDefault).not.toHaveBeenCalled();
});

it("removes zoom actions from nested native menus without disabling editing or window zoom", () => {
	const items = ["zoomin", "zoomout", "resetzoom", "copy", "paste", "zoom", "togglefullscreen"].map(
		(role) => ({
			role,
			enabled: true,
			visible: true,
			accelerator: "CmdOrCtrl+=",
			registerAccelerator: true,
		}),
	);
	native.menu = { items: [{ submenu: { items } }] } as unknown as Electron.Menu;
	for (const item of items) Object.defineProperty(item, "accelerator", { writable: false });
	windowFixture();
	for (const item of items.slice(0, 3)) {
		expect(item).toMatchObject({
			enabled: false,
			visible: false,
			registerAccelerator: false,
		});
	}
	for (const item of items.slice(3)) expect(item).toMatchObject({ enabled: true, visible: true });
});
